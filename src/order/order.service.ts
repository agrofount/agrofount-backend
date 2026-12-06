import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cache, CACHE_MANAGER } from '@nestjs/cache-manager';
import { CreateOrderDto, OrderItemDto } from './dto/create-order.dto';
import { UpdateOrderDto } from './dto/update-order.dto';
import { AdminCancelOrderDto } from './dto/admin-cancel-order.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { OrderEntity } from './entities/order.entity';
import { DataSource, Repository, SelectQueryBuilder } from 'typeorm';
import {
  PaymentChannel,
  PaymentMethod,
  PaymentStatus,
} from '../payment/enum/payment.enum';
import { PaymentService } from '../payment/payment.service';
import { UserEntity } from '../user/entities/user.entity';

import {
  FilterOperator,
  paginate,
  PaginateConfig,
  Paginated,
  PaginationLimit,
  PaginateQuery,
} from 'nestjs-paginate';
import { AdminEntity } from '../admins/entities/admin.entity';
import { UserTypes } from '../auth/enums/role.enum';
import { plainToInstance } from 'class-transformer';
import { PaymentEntity } from '../payment/entities/payment.entity';
import { OrderSettings, OrderStatus } from './enums/order.enum';
import { VoucherService } from '../voucher/voucher.service';
import { VoucherDiscountType } from '../voucher/entities/voucher.entity';
import { ProductLocationService } from '../product-location/product-location.service';
import { UpdateOrderItemDto } from './dto/update-order-item.dto';
import { randomUUID } from 'crypto';
import { InventoryService } from '../inventory/inventory.service';
import { CartService } from '../cart/cart.service';
import { OutboxService } from '../outbox/outbox.service';
import { ConfigService } from '@nestjs/config';
import { ComplaintsService } from '../complaints/complaints.service';
import { PostcodeService } from '../postcode/postcode.service';
import { LogisticsPricingService } from '../logistics-pricing/logistics-pricing.service';

export type BankAccount = {
  bankName: string;
  accountName: string;
  accountNumber: string;
};

@Injectable()
export class OrderService {
  private logger = new Logger(OrderService.name);
  constructor(
    @Inject(CACHE_MANAGER) private readonly cacheManager: Cache,
    @InjectRepository(OrderEntity)
    private readonly orderRepository: Repository<OrderEntity>,
    private readonly paymentService: PaymentService,
    private readonly voucherService: VoucherService,
    private readonly productLocationService: ProductLocationService,
    private readonly dataSource: DataSource,
    private readonly inventoryService: InventoryService,
    private readonly cartService: CartService,
    private readonly outboxService: OutboxService,
    private readonly configService: ConfigService,
    private readonly logisticsPricingService: LogisticsPricingService,
    private readonly postcodeService: PostcodeService,
    private readonly complaintsService: ComplaintsService,
  ) {}

  private getBankAccounts(): BankAccount[] {
    try {
      const raw = this.configService.get<string>('BANK_ACCOUNTS');
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (a) => a?.bankName && a?.accountName && a?.accountNumber,
      );
    } catch {
      this.logger.warn('BANK_ACCOUNTS env var is not valid JSON');
      return [];
    }
  }

  /**
   * Checkout address check. The customer types an address as usual and the
   * postcode is optional. For delivery orders NIPOST finds the postcode and
   * confirms state, LGA and area. A confirmed address gets trusted state and
   * location data for pricing and routing. A mismatch keeps the typed address
   * and is flagged for support. An unknown address or an outage never blocks
   * the sale. A malformed customer-supplied postcode is a 400.
   */
  private async applyPostcode(
    address: CreateOrderDto['address'] | undefined,
    isPickup: boolean,
  ): Promise<{
    address: any;
    mismatch?: { postcode: string; fields: string[] };
  }> {
    if (!address) return { address };
    // Never trust client-supplied verification fields.
    const rest: any = { ...address };
    for (const field of [
      'postcodeVerified',
      'postcodeMismatch',
      'latitude',
      'longitude',
      'lga',
    ]) {
      delete rest[field];
    }
    if (rest.postcode)
      rest.postcode = this.postcodeService.normalize(rest.postcode);
    if (isPickup) {
      return {
        address: rest.postcode ? { ...rest, postcodeVerified: false } : rest,
      };
    }

    const result = await Promise.race([
      this.postcodeService.resolve(rest),
      new Promise<{ status: 'unavailable' }>((resolve) =>
        setTimeout(() => resolve({ status: 'unavailable' }), 6_000).unref(),
      ),
    ]);

    if (result.status === 'verified') {
      const { record, stateId, postcode } = result;
      return {
        address: {
          ...rest,
          postcode,
          postcodeVerified: true,
          state: record.state || rest.state,
          stateId,
          lga: record.lga,
          latitude: record.latitude,
          longitude: record.longitude,
        },
      };
    }
    if (result.status === 'mismatch') {
      return {
        address: {
          ...rest,
          postcode: result.postcode,
          postcodeVerified: false,
          postcodeMismatch: result.mismatches,
        },
        mismatch: { postcode: result.postcode, fields: result.mismatches },
      };
    }
    return { address: { ...rest, postcodeVerified: false } };
  }

  /** After the order exists: save the postcode on the profile, or flag a mismatch to support. */
  private async recordPostcodeOutcome(
    user: UserEntity,
    order: OrderEntity,
    mismatch?: { postcode: string; fields: string[] },
  ): Promise<void> {
    try {
      const address = order.address as any;
      if (address?.postcodeVerified && address.postcode) {
        await this.dataSource
          .getRepository(UserEntity)
          .update(user.id, { postcode: address.postcode });
      }
      if (mismatch) {
        await this.complaintsService.create(user, {
          subject: 'Delivery address and postcode mismatch',
          description: `Order ${order.code}: the typed ${mismatch.fields.join(
            ' and ',
          )} does not match postcode ${
            mismatch.postcode
          }. Please confirm the delivery location with the customer before dispatch.`,
          orderId: order.id,
        });
      }
    } catch (error) {
      this.logger.warn(
        `Postcode follow-up failed for order ${order.id}: ${
          error?.message || error
        }`,
      );
    }
  }

  generateOrderCode() {
    return `ORD-${randomUUID()}`;
  }

  async create(dto: CreateOrderDto, user: UserEntity) {
    try {
      const {
        paymentMethod,
        address: rawAddress,
        paymentChannel = PaymentChannel.Paystack,
        isPickup,
        voucherCode,
        phoneNumber,
        fullName,
        pickupDate,
        pickupTime,
        idempotencyKey,
      } = dto;

      const indenpotencyCheck = await this.checkIdempotency(
        idempotencyKey,
        user,
      );
      if (indenpotencyCheck) {
        return indenpotencyCheck;
      }

      if (!Object.values(PaymentMethod).includes(paymentMethod)) {
        throw new BadRequestException('Invalid payment method');
      }

      const { address, mismatch } = await this.applyPostcode(
        rawAddress,
        isPickup,
      );

      const cartData = await this.cartService.getCartData(user.id);

      await this.validateItemAvailability(cartData);

      const unadjustedSummary = await this.calculateOrderSummary(
        cartData,
        isPickup,
        { deliveryState: address?.stateId || address?.state },
      );
      const discountAmount = await this.validateVoucher(
        voucherCode,
        user,
        unadjustedSummary.subTotal,
      );

      const summary = await this.calculateOrderSummary(cartData, isPickup, {
        deliveryState: address?.stateId || address?.state,
        discountAmount,
      });
      const pickupSchedule = this.normalizePickupSchedule(
        isPickup,
        pickupDate,
        pickupTime,
      );

      const orderData: Partial<OrderEntity> = {
        user,
        userId: user.id,
        items: this.buildOrderItems(cartData),
        totalPrice: summary.totalPrice,
        paymentMethod,
        paymentChannel,
        address: address || ({} as any),
        subTotal: summary.subTotal,
        phoneNumber,
        fullName,
        isPickup,
        pickupDate: pickupSchedule.pickupDate,
        pickupTime: pickupSchedule.pickupTime,
        vat: summary.vat,
        deliveryFee: summary.deliveryFee,
        code: this.generateOrderCode(),
        voucherCode,
        idempotencyKey: idempotencyKey || null,
        discountAmount,
        volumeDiscountSavings: summary.volumeDiscountSavings,
        volumeDiscountApplied: summary.volumeDiscountApplied,
        originalSubTotal: summary.originalSubTotal,
        metadata: {
          vtpDetails: this.extractVtpDetails(cartData), // Store VTP metadata
          logistics: {
            state: summary.logisticsState,
            lines: summary.logisticsLines,
          },
        },
      };

      const orderEntity = this.orderRepository.create(orderData);

      let createdOrder: OrderEntity;
      let orderCreatedEventId: string;
      try {
        const created = await this.dataSource.transaction(async (manager) => {
          const saved = await manager
            .getRepository(OrderEntity)
            .save(orderEntity);
          try {
            await this.inventoryService.reserveOrder(
              saved.id,
              saved.items.map((item) => ({
                id: item.id,
                unit: item.unit,
                quantity: item.quantity,
              })),
              manager,
              paymentMethod === PaymentMethod.PayNow ? 30 : 24 * 60,
            );
          } catch (inventoryError) {
            this.logger.warn(
              `Inventory reservation skipped for order ${saved.id}: ${inventoryError?.message}`,
            );
          }
          if (voucherCode) {
            await this.voucherService.markAsUsed(voucherCode, user, manager);
          }
          const event = await this.outboxService.create(
            'order.created',
            { orderId: saved.id },
            manager,
          );
          return { order: saved, eventId: event.id };
        });
        createdOrder = created.order;
        orderCreatedEventId = created.eventId;
      } catch (error: any) {
        if (error?.code === '23505' && idempotencyKey) {
          const existing = await this.orderRepository.findOne({
            where: { user: { id: user.id }, idempotencyKey },
          });
          if (existing) {
            // Warm the cache so future retries are served from Redis, not DB
            await this.setIndempotencyKey(
              idempotencyKey,
              user,
              existing.id,
            ).catch(() => {});
            return {
              order: plainToInstance(OrderEntity, existing),
              payment: await this.resumePayment(existing, user),
            };
          }
        }
        throw error;
      }

      if (createdOrder) {
        try {
          await this.setIndempotencyKey(idempotencyKey, user, createdOrder.id);
        } catch (error) {
          this.logger.warn(
            'Order created but idempotency cache could not be updated',
            error?.message || error,
          );
        }
        await this.outboxService.dispatch(orderCreatedEventId);
        await this.recordPostcodeOutcome(user, createdOrder, mismatch);
      }

      if (paymentMethod != PaymentMethod.PayLater) {
        const payment = await this.paymentService.processPayment(
          paymentChannel,
          paymentMethod,
          {
            amount: summary.totalPrice,
            email: user.email,
            phone: user.phone,
            orderId: createdOrder.id,
          },
        );

        if (!payment) {
          throw new InternalServerErrorException(
            'Order was created but payment initialization failed',
          );
        }

        return {
          order: plainToInstance(OrderEntity, createdOrder),
          payment: plainToInstance(PaymentEntity, payment),
          bankAccounts:
            paymentMethod === PaymentMethod.BankTransfer
              ? this.getBankAccounts()
              : undefined,
        };
      }

      return {
        order: plainToInstance(OrderEntity, createdOrder),
        payment: null,
      };
    } catch (error) {
      console.error(`Error creating order for user ${user.id}:`, error);
      throw error;
    }
  }

  normalizePickupSchedule(
    isPickup: boolean,
    pickupDate?: string | Date,
    pickupTime?: string,
  ): Pick<OrderEntity, 'pickupDate' | 'pickupTime'> {
    if (!isPickup) {
      return { pickupDate: null, pickupTime: null };
    }

    if (!pickupDate) {
      throw new BadRequestException('Pickup date is required');
    }

    if (!pickupTime) {
      throw new BadRequestException('Pickup time is required');
    }

    const parsedPickupDate =
      pickupDate instanceof Date ? pickupDate : new Date(pickupDate);

    if (Number.isNaN(parsedPickupDate.getTime())) {
      throw new BadRequestException('Invalid pickup date');
    }

    if (!/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(pickupTime)) {
      throw new BadRequestException('Invalid pickup time');
    }

    return {
      pickupDate: parsedPickupDate,
      pickupTime: pickupTime.length === 5 ? `${pickupTime}:00` : pickupTime,
    };
  }

  async getCheckoutSummary(
    user: UserEntity,
    options: {
      isPickup: boolean;
      deliveryState?: string;
      voucherCode?: string;
    },
  ) {
    const cartData = await this.cartService.getCartData(user.id);
    await this.validateItemAvailability(cartData);
    const unadjustedSummary = await this.calculateOrderSummary(
      cartData,
      options.isPickup,
      { deliveryState: options.deliveryState },
    );
    const discountAmount = await this.validateVoucher(
      options.voucherCode,
      user,
      unadjustedSummary.subTotal,
    );
    return this.calculateOrderSummary(cartData, options.isPickup, {
      deliveryState: options.deliveryState,
      discountAmount,
    });
  }

  async addItems(id: string, dto: OrderItemDto[], admin: AdminEntity) {
    if (dto.length === 0 || dto.length > 50) {
      throw new BadRequestException('Provide between 1 and 50 order items');
    }
    const uniqueLines = new Set(dto.map((item) => `${item.id}:${item.unit}`));
    if (uniqueLines.size !== dto.length) {
      throw new BadRequestException('Duplicate product and unit lines');
    }

    const enrichedItems = await Promise.all(
      dto.map(async (item) => {
        const productLocation = await this.productLocationService.findById(
          item.id,
        );
        if (productLocation.isDraft || !productLocation.isAvailable) {
          throw new ConflictException('Product is not available');
        }
        const uom = productLocation.uom.find(
          (candidate) => candidate.unit === item.unit,
        );
        if (!uom) throw new BadRequestException('Unit of Measure not found');
        const tier = uom.vtp?.find(
          (candidate) =>
            item.quantity >= candidate.minVolume &&
            item.quantity <= candidate.maxVolume,
        );
        return {
          id: productLocation.id,
          name: productLocation.product?.name,
          quantity: item.quantity,
          price: Number(tier?.price ?? uom.platformPrice),
          unit: item.unit,
          productId: productLocation.product?.id,
          productName: productLocation.product?.name,
          productSlug: productLocation.productSlug,
          images: productLocation.product?.images || [],
          stateId: productLocation.state?.id,
          stateName: productLocation.state?.name,
          countryId: productLocation.country?.id,
          countryName: productLocation.country?.name,
        };
      }),
    );

    const result = await this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(OrderEntity);
      const order = await repository.findOne({
        where: { id },
        relations: ['user'],
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) throw new NotFoundException('Order not found');
      if (
        order.status !== OrderStatus.Pending ||
        order.paymentStatus !== PaymentStatus.Pending
      ) {
        throw new ConflictException(
          'Items can only be added to an unpaid pending order',
        );
      }
      const existingLines = new Set(
        (order.items || []).map((item) => `${item.id}:${item.unit}`),
      );
      if (
        enrichedItems.some((item) =>
          existingLines.has(`${item.id}:${item.unit}`),
        )
      ) {
        throw new ConflictException(
          'Order already contains this item and unit',
        );
      }

      await this.inventoryService.reserveOrder(id, dto, manager, 30);
      order.items = [...(order.items || []), ...enrichedItems];
      order.updatedByAdmin = true;
      order.updatedById = admin.id;

      const subTotal = order.items.reduce(
        (sum, item) => sum + Number(item.price) * Number(item.quantity),
        0,
      );
      const deliveryFee = 0;
      const vat = (subTotal * OrderSettings.vat_charge) / 100;
      order.subTotal = Number(subTotal.toFixed(2));
      order.deliveryFee = deliveryFee;
      order.vat = Number(vat.toFixed(2));
      order.totalPrice = Number(
        Math.max(
          0,
          subTotal + deliveryFee + vat - Number(order.discountAmount || 0),
        ).toFixed(2),
      );
      const saved = await repository.save(order);
      const event = await this.outboxService.create(
        'order.updated',
        {
          orderId: saved.id,
          message: 'Order items have been updated by an admin.',
        },
        manager,
      );
      return { saved, eventId: event.id };
    });
    await this.outboxService.dispatch(result.eventId);
    return plainToInstance(OrderEntity, result.saved);
  }

  async findAll(
    query: PaginateQuery,
    user: UserEntity | AdminEntity,
    state?: string,
  ): Promise<Paginated<OrderEntity>> {
    try {
      const isAdmin = user.userType === UserTypes.System;

      // Define pagination options
      const paginationOptions: PaginateConfig<OrderEntity> = {
        sortableColumns: [
          'id',
          'status',
          'paymentMethod',
          'createdAt',
          'totalPrice',
        ],
        nullSort: 'last',
        searchableColumns: ['status', 'paymentMethod', 'user.username'],
        defaultSortBy: [['createdAt', 'DESC']],
        filterableColumns: {
          category: [FilterOperator.EQ],
          price: [FilterOperator.GTE, FilterOperator.LTE],
          createdAt: [FilterOperator.GTE, FilterOperator.LTE],
          status: [FilterOperator.EQ],
          userId: [FilterOperator.EQ],
        },
        // `where` is only honored by nestjs-paginate when a plain Repository
        // is passed in — once we switch to a query builder below (needed to
        // filter on the JSON `address.state` field), it's silently ignored,
        // so the same ownership restriction is re-applied manually there.
        where: state
          ? undefined
          : isAdmin
          ? undefined
          : { user: { id: user.id } },
        relations: ['user'],
        defaultLimit: 25,
        maxLimit: isAdmin ? PaginationLimit.NO_PAGINATION : 100,
      };

      const target = this.buildFindAllTarget(state, isAdmin, user);

      const result = await paginate(query, target, paginationOptions);

      // Transform the data array so @Exclude takes effect
      result.data = plainToInstance(OrderEntity, result.data);

      return result;
    } catch (error: any) {
      this.logger.error('Failed to fetch orders', error?.stack || error);
      throw new InternalServerErrorException('Failed to fetch orders');
    }
  }

  // `address` is a JSON column, so filtering by state can't go through
  // filterableColumns — it needs a JSON path expression on a query builder
  // instead of the repository nestjs-paginate would use by default (it
  // builds its own with the alias '__root'). When we switch to our own
  // query builder, nestjs-paginate silently stops applying `config.where`,
  // so the non-admin ownership restriction has to be re-applied here too.
  buildFindAllTarget(
    state: string | undefined,
    isAdmin: boolean,
    user: UserEntity | AdminEntity,
  ): Repository<OrderEntity> | SelectQueryBuilder<OrderEntity> {
    if (!state) return this.orderRepository;

    const qb = this.orderRepository.createQueryBuilder('__root');
    qb.andWhere(`__root.address ->> 'state' ILIKE :state`, {
      state: `%${state}%`,
    });
    if (!isAdmin) {
      qb.andWhere('__root.userId = :userId', { userId: user.id });
    }
    return qb;
  }

  async getMonthlyTarget() {
    const target = 45000000;

    // Get the start and end dates for the current month
    const startOfMonth = new Date(
      new Date().getFullYear(),
      new Date().getMonth(),
      1,
    );
    const endOfMonth = new Date(
      new Date().getFullYear(),
      new Date().getMonth() + 1,
      0,
      23,
      59,
      59,
    );

    // Calculate the total sales for the current month
    const result = await this.orderRepository
      .createQueryBuilder('order')
      .select('SUM(order.totalPrice)', 'totalSales')
      .where('order.createdAt BETWEEN :start AND :end', {
        start: startOfMonth,
        end: endOfMonth,
      })
      .andWhere('order.paymentStatus = :status', {
        status: PaymentStatus.Completed,
      })
      .getRawOne();

    const totalSales = parseFloat(result.totalSales) || 0;

    // Calculate the percentage of target completion
    const percentageCompletion = ((totalSales / target) * 100).toFixed(2);

    let message = '';
    const percentage = parseFloat(percentageCompletion);

    if (percentage >= 100) {
      message = 'Excellent! You have achieved your monthly target.';
    } else if (percentage >= 75) {
      message = 'Great! Your goal is almost complete.';
    } else if (percentage >= 50) {
      message = 'Good progress! Keep pushing to reach your target.';
    } else {
      message = 'You are off to a slow start. Let’s pick up the pace!';
    }

    return {
      target,
      totalSales,
      percentageCompletion: `${percentageCompletion}%`,
      message,
    };
  }

  async findOne(id: string, actor?: UserEntity | AdminEntity) {
    const order = await this.orderRepository.findOne({
      where: { id },
      relations: ['user'],
    });

    if (!order) {
      throw new NotFoundException(`Order with ID ${id} not found`);
    }

    if (
      actor &&
      actor.userType !== UserTypes.System &&
      order.userId !== actor.id
    ) {
      throw new ConflictException('You are not authorized to view this order');
    }

    const payment = await this.paymentService.findByOrderId(id);
    const amount = payment ? Number(payment.amount) : 0;
    const amountPaid = payment ? Number(payment.amountPaid ?? 0) : 0;
    return Object.assign(plainToInstance(OrderEntity, order), {
      // Payment summary so a partially paid order shows what was received.
      payment: payment
        ? {
            id: payment.id,
            paymentStatus: payment.paymentStatus,
            paymentMethod: payment.paymentMethod,
            amount,
            amountPaid,
            balance: Math.max(0, Math.round((amount - amountPaid) * 100) / 100),
          }
        : null,
    });
  }

  async update(
    id: string,
    updateOrderDto: UpdateOrderDto,
  ): Promise<OrderEntity> {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(OrderEntity);
      const order = await repo.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) throw new NotFoundException(`Order with ID ${id} not found`);
      this.assertOrderTransition(order.status, updateOrderDto.status);
      if (
        updateOrderDto.status === OrderStatus.Cancelled &&
        order.paymentStatus === PaymentStatus.Completed
      ) {
        throw new ConflictException(
          'Paid orders require a refund before cancellation',
        );
      }
      if (
        updateOrderDto.status === OrderStatus.Cancelled &&
        order.paymentStatus === PaymentStatus.Partial
      ) {
        throw new ConflictException(
          'Partially paid orders cannot be cancelled until the payment is settled or refunded',
        );
      }
      order.status = updateOrderDto.status;
      if (order.status === OrderStatus.Cancelled) {
        await this.inventoryService.releaseOrder(order.id, manager);
      }
      return plainToInstance(OrderEntity, await repo.save(order));
    });
  }

  async confirmOrderReceived(
    id: string,
    user: UserEntity,
  ): Promise<OrderEntity> {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(OrderEntity);
      const order = await repo.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) throw new NotFoundException(`Order with ID ${id} not found`);
      if (order.userId !== user.id) {
        throw new ConflictException(
          'You are not authorized to confirm this order',
        );
      }
      this.assertOrderTransition(order.status, OrderStatus.Delivered);
      order.status = OrderStatus.Delivered;
      return repo.save(order);
    });
  }

  async cancelOrder(
    id: string,
    user: UserEntity | AdminEntity,
  ): Promise<OrderEntity> {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(OrderEntity);
      const order = await repo.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) throw new NotFoundException(`Order with ID ${id} not found`);
      if (order.userId !== user.id && user.userType !== UserTypes.System) {
        throw new ConflictException(
          'You are not authorized to cancel this order',
        );
      }
      if (order.paymentStatus === PaymentStatus.Completed) {
        throw new ConflictException(
          'Paid orders require a refund before cancellation',
        );
      }
      if (order.paymentStatus === PaymentStatus.Partial) {
        throw new ConflictException(
          'Partially paid orders cannot be cancelled until the payment is settled or refunded',
        );
      }
      this.assertOrderTransition(order.status, OrderStatus.Cancelled);
      order.status = OrderStatus.Cancelled;
      order.paymentStatus = PaymentStatus.Cancelled;
      await this.inventoryService.releaseOrder(order.id, manager);
      return repo.save(order);
    });
  }

  /**
   * Admin cancellation for pending or confirmed orders, paid or not.
   * Unpaid orders are cancelled immediately. Paid orders start a full refund
   * (wallet refunds settle at once; Paystack refunds cancel the order when the
   * refund webhook confirms). Offline methods are cancelled and flagged for a
   * manual refund.
   */
  async adminCancelOrder(
    id: string,
    admin: AdminEntity,
    dto: AdminCancelOrderDto,
  ) {
    const existing = await this.orderRepository.findOne({ where: { id } });
    if (!existing) throw new NotFoundException(`Order with ID ${id} not found`);
    if (existing.status === OrderStatus.Cancelled) {
      throw new ConflictException('Order is already cancelled');
    }
    this.assertOrderTransition(existing.status, OrderStatus.Cancelled);

    const payment = await this.paymentService.findByOrderId(id);
    if (
      existing.paymentStatus === PaymentStatus.Partial ||
      payment?.paymentStatus === PaymentStatus.Partial
    ) {
      throw new ConflictException(
        'Partially paid orders cannot be cancelled until the payment is settled or refunded',
      );
    }
    const isPaid =
      [PaymentStatus.Completed, PaymentStatus.RefundPending].includes(
        existing.paymentStatus,
      ) ||
      (payment &&
        [PaymentStatus.Completed, PaymentStatus.RefundPending].includes(
          payment.paymentStatus,
        ));

    if (isPaid && payment) {
      const onlineRefund = [
        PaymentMethod.PayNow,
        PaymentMethod.Wallet,
      ].includes(payment.paymentMethod);
      if (onlineRefund) {
        const refund = await this.paymentService.createRefund(
          payment.id,
          { idempotencyKey: dto.idempotencyKey, reason: dto.reason },
          admin.id,
        );
        const order = await this.orderRepository.findOne({ where: { id } });
        this.logger.log(
          `Admin ${admin.id} cancelled paid order ${id} via refund ${refund.id}: ${dto.reason}`,
        );
        // Order fields stay at the top level so existing clients keep working.
        return { ...order, refund, requiresManualRefund: false };
      }
    }

    const order = await this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(OrderEntity);
      const locked = await repo.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) throw new NotFoundException(`Order with ID ${id} not found`);
      this.assertOrderTransition(locked.status, OrderStatus.Cancelled);
      if (locked.status === OrderStatus.Cancelled) {
        throw new ConflictException('Order is already cancelled');
      }
      // Held reservations are released; committed ones are restocked.
      await this.inventoryService.releaseOrder(locked.id, manager);
      await this.inventoryService.restockOrder(locked.id, manager);
      locked.status = OrderStatus.Cancelled;
      if (!isPaid) {
        locked.paymentStatus = PaymentStatus.Cancelled;
        await manager
          .getRepository(PaymentEntity)
          .update(
            { orderId: id, paymentStatus: PaymentStatus.Pending },
            { paymentStatus: PaymentStatus.Cancelled },
          );
      }
      return repo.save(locked);
    });
    this.logger.log(
      `Admin ${admin.id} cancelled order ${id} (paid=${!!isPaid}): ${
        dto.reason
      }`,
    );
    return { ...order, refund: null, requiresManualRefund: !!isPaid };
  }

  async calculateOrderSummary(
    cartData: Record<string, Record<string, any>>,
    isPickup: boolean,
    options: number | { deliveryState?: string; discountAmount?: number } = {},
  ) {
    const deliveryState =
      typeof options === 'number' ? undefined : options.deliveryState;
    const discountAmount =
      typeof options === 'number' ? options : options.discountAmount || 0;
    let subTotal = 0;
    let totalSavings = 0; // Track total savings from volume discounts
    let itemsCount = 0;
    let volumeDiscountApplied = false;

    for (const item in cartData) {
      for (const uom in cartData[item]) {
        try {
          const itemData = cartData[item][uom];
          if (itemData['quantity'] > 0) {
            // Use actualUnitPrice if available (from VTP), otherwise fall back to platformPrice
            const unitPrice =
              itemData['actualUnitPrice'] || itemData['platformPrice'];
            const itemTotal = unitPrice * itemData['quantity'];

            subTotal += itemTotal;
            itemsCount += itemData['quantity'];

            // Calculate savings if VTP was applied
            if (itemData['priceDetails']?.isVolumeDiscount) {
              totalSavings += itemData['priceDetails'].savings;
              volumeDiscountApplied = true;
            }
          }
        } catch (error) {
          console.error('Failed to calculate item:', item, uom, error);
          throw new BadRequestException('Failed to calculate order summary');
        }
      }
    }

    const { vat_charge } = OrderSettings;
    const logisticsQuote = isPickup
      ? { deliveryFee: 0, lines: [], state: undefined }
      : await this.logisticsPricingService.calculateForCart(
          cartData,
          deliveryState,
        );
    const deliveryFee = logisticsQuote.deliveryFee;
    const vat = (subTotal * vat_charge) / 100;
    if (discountAmount < 0 || discountAmount >= subTotal + deliveryFee + vat) {
      throw new BadRequestException(
        'Voucher discount must be less than the order total',
      );
    }
    const finalAmount = subTotal + deliveryFee + vat - discountAmount;
    const totalPrice = parseFloat(finalAmount.toFixed(2));

    return {
      subTotal: parseFloat(subTotal.toFixed(2)),
      totalPrice,
      vat: parseFloat(vat.toFixed(2)),
      deliveryFee: parseFloat(deliveryFee.toFixed(2)),
      logisticsLines: logisticsQuote.lines,
      logisticsState: logisticsQuote.state,
      discountAmount: parseFloat(discountAmount.toFixed(2)),
      volumeDiscountSavings: parseFloat(totalSavings.toFixed(2)),
      volumeDiscountApplied,
      itemsCount,
      originalSubTotal: volumeDiscountApplied
        ? parseFloat((subTotal + totalSavings).toFixed(2))
        : parseFloat(subTotal.toFixed(2)),
    };
  }

  async validateVoucher(
    voucherCode: string,
    user: UserEntity,
    subTotal: number,
  ): Promise<number> {
    if (!voucherCode) {
      return 0; // No voucher code provided, no discount
    }
    const voucher = await this.voucherService.findOne(voucherCode, user);

    if (voucher.currency !== 'NGN') {
      throw new BadRequestException('Voucher currency is not supported');
    }
    if (subTotal < Number(voucher.minimumSpend)) {
      throw new BadRequestException(
        `Voucher requires a minimum spend of ${voucher.minimumSpend}`,
      );
    }

    if (voucher.discountType === VoucherDiscountType.Percentage) {
      return (
        Math.round(((subTotal * Number(voucher.amount)) / 100) * 100) / 100
      );
    }
    return Number(voucher.amount);
  }

  async getTotalSales(): Promise<number> {
    const result = await this.orderRepository
      .createQueryBuilder('order')
      .select('SUM(order.totalPrice)', 'totalSales')
      .where('order.paymentStatus = :status', {
        status: PaymentStatus.Completed,
      })
      .getRawOne();

    return parseFloat(result.totalSales) || 0;
  }

  async updateOrderItem(
    orderId: string,
    user: AdminEntity,
    dto: UpdateOrderItemDto,
  ): Promise<OrderEntity> {
    const { orderItemId, uomId, newVendorPrice } = dto;

    // Fetch the order
    const order = await this.findOne(orderId);

    // Rebuild items array with updated UOM price
    let found = false;
    order.items = order.items.map((item) => {
      if (item.id === orderItemId) {
        const updatedUoms = item.uom?.map((u) => {
          if (u.id === uomId) {
            found = true;
            return { ...u, vendorPrice: newVendorPrice };
          }
          return u;
        });

        if (!found)
          throw new NotFoundException('UoM not found for the order item');

        return { ...item, uom: updatedUoms };
      }
      return item;
    });

    order.updatedById = user.id;

    await this.orderRepository.save(order);
    return this.findOne(orderId);
  }

  // Helper method to extract VTP details for metadata
  private extractVtpDetails(cartData: Record<string, any>) {
    const vtpItems = [];
    for (const itemId in cartData) {
      for (const uom in cartData[itemId]) {
        const item = cartData[itemId][uom];
        if (item.priceDetails?.isVolumeDiscount) {
          vtpItems.push({
            itemId,
            uom,
            minVolume: item.priceDetails.matchedVtp.minVolume,
            maxVolume: item.priceDetails.matchedVtp.maxVolume,
            discount: item.priceDetails.discountPercentage,
            savings: item.priceDetails.savings,
          });
        }
      }
    }
    return vtpItems;
  }

  // Helper method to validate item availability
  private async validateItemAvailability(cartData: Record<string, any>) {
    for (const itemId in cartData) {
      for (const uom in cartData[itemId]) {
        const item = cartData[itemId][uom];
        const productLocation = await this.productLocationService.findById(
          itemId,
        );
        const uomData = productLocation.uom.find((u) => u.unit === uom);

        if (!uomData) {
          throw new BadRequestException(
            `Product ${itemId} with UOM ${uom} no longer available`,
          );
        }
        const quantity = Number(item.quantity);
        if (!Number.isFinite(quantity) || quantity <= 0) {
          throw new BadRequestException(
            'Cart quantity must be greater than zero',
          );
        }
        if (!productLocation.isAvailable || productLocation.isDraft) {
          throw new BadRequestException(`Product ${itemId} is not available`);
        }

        const matchedVtp = uomData.vtp?.find(
          (tier) => quantity >= tier.minVolume && quantity <= tier.maxVolume,
        );
        item.platformPrice = Number(uomData.platformPrice);
        item.actualUnitPrice = Number(
          matchedVtp?.price ?? uomData.platformPrice,
        );
        item.productLocation = productLocation;
        item.priceDetails = {
          isVolumeDiscount: Boolean(matchedVtp),
          originalUnitPrice: Number(uomData.platformPrice),
          discountPercentage: matchedVtp?.discount || 0,
          matchedVtp,
          savings: matchedVtp
            ? (Number(uomData.platformPrice) - Number(matchedVtp.price)) *
              quantity
            : 0,
        };
      }
    }
  }

  private buildOrderItems(cartData: Record<string, any>): any[] {
    const items = [];
    for (const itemId of Object.keys(cartData)) {
      for (const unit of Object.keys(cartData[itemId])) {
        const cartItem = cartData[itemId][unit];
        const productLocation = cartItem.productLocation;
        items.push({
          id: itemId,
          name: productLocation.product?.name || productLocation.name,
          quantity: Number(cartItem.quantity),
          price: Number(cartItem.actualUnitPrice),
          unit,
          productId: productLocation.product?.id,
          productName: productLocation.product?.name,
          productSlug: productLocation.productSlug,
          images: productLocation.product?.images || [],
          stateId: productLocation.state?.id,
          stateName: productLocation.state?.name,
          countryId: productLocation.country?.id,
          countryName: productLocation.country?.name,
        });
      }
    }
    return items;
  }

  private async checkIdempotency(
    idempotencyKey: string,
    user: UserEntity,
  ): Promise<any> {
    if (!idempotencyKey) {
      return null; // No idempotency key provided
    }

    const idempotencyCacheKey = `order:idempotency:${user.id}:${idempotencyKey}`;
    const existingOrderId = await this.cacheManager.get(idempotencyCacheKey);

    if (existingOrderId) {
      this.logger.log(
        `Idempotent order creation detected for user ${user.id} with key ${idempotencyKey}`,
      );
      const existingOrder = await this.findOne(existingOrderId as string);
      return {
        order: plainToInstance(OrderEntity, existingOrder),
        payment: await this.resumePayment(existingOrder, user),
      };
    }

    const existingOrder = await this.orderRepository.findOne({
      where: { user: { id: user.id }, idempotencyKey },
    });
    if (existingOrder) {
      await this.setIndempotencyKey(idempotencyKey, user, existingOrder.id);
      return {
        order: plainToInstance(OrderEntity, existingOrder),
        payment: await this.resumePayment(existingOrder, user),
      };
    }

    return null; // No existing order found
  }

  private async setIndempotencyKey(
    idempotencyKey: string,
    user: UserEntity,
    orderId: string,
  ) {
    if (!idempotencyKey) {
      return; // No idempotency key provided
    }

    const idempotencyCacheKey = `order:idempotency:${user.id}:${idempotencyKey}`;
    await this.cacheManager.set(
      idempotencyCacheKey,
      orderId,
      24 * 60 * 60 * 1000,
    ); // 24 hours TTL

    this.logger.log(
      `Set idempotency key for user ${user.id} with key ${idempotencyKey} to order ${orderId}`,
    );
  }

  private async resumePayment(order: OrderEntity, user: UserEntity) {
    if (order.paymentMethod === PaymentMethod.PayLater) return null;
    try {
      return await this.paymentService.processPayment(
        order.paymentChannel || PaymentChannel.Paystack,
        order.paymentMethod,
        {
          amount: Number(order.totalPrice),
          email: user.email,
          phone: user.phone,
          orderId: order.id,
        },
      );
    } catch (error) {
      this.logger.warn(
        `Could not resume payment for order ${order.id}: ${
          error?.message || error
        }`,
      );
      return null;
    }
  }

  private assertOrderTransition(from: OrderStatus, to: OrderStatus): void {
    if (from === to) return;
    const allowed: Record<OrderStatus, OrderStatus[]> = {
      [OrderStatus.Pending]: [OrderStatus.Confirmed, OrderStatus.Cancelled],
      [OrderStatus.Confirmed]: [OrderStatus.Shipped, OrderStatus.Cancelled],
      [OrderStatus.Shipped]: [OrderStatus.Delivered, OrderStatus.Returned],
      [OrderStatus.Delivered]: [OrderStatus.Returned],
      [OrderStatus.Cancelled]: [],
      [OrderStatus.Returned]: [],
    };
    if (!allowed[from]?.includes(to)) {
      throw new ConflictException(`Invalid order transition: ${from} -> ${to}`);
    }
  }
}
