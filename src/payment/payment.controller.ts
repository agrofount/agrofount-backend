import {
  Controller,
  Get,
  Body,
  Param,
  Post,
  Logger,
  UseGuards,
  Query,
  Patch,
  DefaultValuePipe,
  ParseEnumPipe,
} from '@nestjs/common';
import { PaymentService } from './payment.service';
import { WebhookGuard } from './guards/webhook.guard';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminAuthGuard } from '../auth/guards/admin.guard';
import { Paginate, Paginated, PaginateQuery } from 'nestjs-paginate';
import { PaymentEntity } from './entities/payment.entity';
import { RolesGuard } from '../auth/guards/roles.guard';
import { RequiredPermissions } from '../auth/decorator/required-permission.decorator';
import { CurrentUser } from '../utils/decorators/current-user.decorator';
import { UserEntity } from '../user/entities/user.entity';
import { PaymentStatus } from './enum/payment.enum';
import { CreateRefundDto } from './dto/create-refund.dto';
import { ConfirmTransferReceivedDto } from './dto/confirm-transfer-received.dto';
import { AdminEntity } from '../admins/entities/admin.entity';
import { StepUpGuard } from '../auth/guards/step-up.guard';

@ApiTags('Payment')
@Controller('payment')
@ApiBearerAuth()
export class PaymentController {
  private readonly logger = new Logger(PaymentController.name);

  constructor(private readonly paymentService: PaymentService) {}

  @ApiTags('Payment')
  @Post('webhook')
  @UseGuards(WebhookGuard)
  async webhook(@Body() body: any) {
    this.logger.log('Webhook received');
    return this.paymentService.handleWebhook(body);
  }

  @Get()
  @ApiOperation({ summary: 'Get All payment records' })
  @UseGuards(JwtAuthGuard, AdminAuthGuard, RolesGuard)
  @ApiTags('Payment')
  @RequiredPermissions('read_payments')
  findAll(@Paginate() query: PaginateQuery): Promise<Paginated<PaymentEntity>> {
    return this.paymentService.findAll(query);
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard, AdminAuthGuard, RolesGuard)
  @RequiredPermissions('read_payments')
  findOne(@Param('id') id: string) {
    return this.paymentService.findOne(id);
  }

  @Patch(':id/confirm')
  @UseGuards(JwtAuthGuard)
  confirmTransfer(
    @Param('id') id: string,
    @CurrentUser() user: UserEntity,
    @Body()
    body?: {
      selectedBankAccount?: {
        bankName: string;
        accountName: string;
        accountNumber: string;
      };
    },
  ) {
    this.logger.log('confirming transfer');
    return this.paymentService.confirmTransfer(
      id,
      user.id,
      body?.selectedBankAccount,
    );
  }

  @Patch(':id/confirm-transfer-received')
  @UseGuards(JwtAuthGuard, AdminAuthGuard, RolesGuard, StepUpGuard)
  @RequiredPermissions('update_payments')
  confirmTransferReceived(
    @Param('id') id: string,
    @Query(
      'status',
      new DefaultValuePipe(PaymentStatus.Completed),
      new ParseEnumPipe(PaymentStatus),
    )
    status: PaymentStatus,
    @Body() body: ConfirmTransferReceivedDto,
  ) {
    this.logger.log('Confirming transfer received');
    return this.paymentService.confirmTransferReceived(
      id,
      status,
      body?.amountPaid,
    );
  }

  @Post(':id/refunds')
  @UseGuards(JwtAuthGuard, AdminAuthGuard, RolesGuard, StepUpGuard)
  @RequiredPermissions('refund_payments')
  createRefund(
    @Param('id') id: string,
    @Body() dto: CreateRefundDto,
    @CurrentUser() admin: AdminEntity,
  ) {
    return this.paymentService.createRefund(id, dto, admin.id);
  }
}
