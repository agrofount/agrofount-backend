import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CreateSupplierDto } from './dto/create-supplier.dto';
import { ListSuppliersDto } from './dto/list-suppliers.dto';
import { UpdateSupplierDto } from './dto/update-supplier.dto';
import {
  SupplierEntity,
  SupplierStatus,
  SupplierType,
} from './entities/supplier.entity';

const UNIQUE_VIOLATION = '23505';

@Injectable()
export class SupplierService {
  constructor(
    @InjectRepository(SupplierEntity)
    private readonly repo: Repository<SupplierEntity>,
  ) {}

  async create(dto: CreateSupplierDto): Promise<SupplierEntity> {
    const email = dto.email.toLowerCase();
    await this.assertEmailFree(email);
    return this.save(
      this.repo.create({
        ...dto,
        email,
        status: dto.status ?? SupplierStatus.PENDING,
      }),
    );
  }

  async findAll(query: ListSuppliersDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const qb = this.repo.createQueryBuilder('supplier');
    if (query.type) qb.andWhere('supplier.type = :type', { type: query.type });
    if (query.status) {
      qb.andWhere('supplier.status = :status', { status: query.status });
    }
    if (query.search) {
      const term = `%${query.search.replace(/[\\%_]/g, '\\$&')}%`;
      qb.andWhere(
        `(supplier.name ILIKE :term OR supplier.email ILIKE :term
          OR supplier.city ILIKE :term OR supplier.state ILIKE :term)`,
        { term },
      );
    }
    const [data, total] = await qb
      .orderBy('supplier.createdAt', 'DESC')
      .addOrderBy('supplier.id', 'ASC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();
    return { data, total, page, limit };
  }

  /** Real totals across all non-deleted suppliers, not page-limited. */
  async stats() {
    const row = await this.repo
      .createQueryBuilder('supplier')
      .select('COUNT(*)', 'total')
      .addSelect(`COUNT(*) FILTER (WHERE supplier.status = :active)`, 'active')
      .addSelect(
        `COUNT(*) FILTER (WHERE supplier.type = :manufacturer)`,
        'manufacturers',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE supplier.type = :distributor)`,
        'distributors',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE supplier.status = :pending)`,
        'pending',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE supplier.status = :suspended)`,
        'suspended',
      )
      .setParameters({
        active: SupplierStatus.ACTIVE,
        pending: SupplierStatus.PENDING,
        suspended: SupplierStatus.SUSPENDED,
        manufacturer: SupplierType.MANUFACTURER,
        distributor: SupplierType.DISTRIBUTOR,
      })
      .getRawOne();
    return {
      total: Number(row.total),
      active: Number(row.active),
      manufacturers: Number(row.manufacturers),
      distributors: Number(row.distributors),
      pending: Number(row.pending),
      suspended: Number(row.suspended),
    };
  }

  async findOne(id: string): Promise<SupplierEntity> {
    const supplier = await this.repo.findOne({ where: { id } });
    if (!supplier) throw new NotFoundException('Supplier not found');
    return supplier;
  }

  async update(id: string, dto: UpdateSupplierDto): Promise<SupplierEntity> {
    const supplier = await this.findOne(id);
    if (dto.email !== undefined) {
      const email = dto.email.toLowerCase();
      if (email !== supplier.email) await this.assertEmailFree(email, id);
      dto = { ...dto, email };
    }
    Object.assign(supplier, dto);
    return this.save(supplier);
  }

  async remove(id: string): Promise<void> {
    await this.findOne(id);
    await this.repo.softDelete(id);
  }

  private async assertEmailFree(email: string, exceptId?: string) {
    const qb = this.repo
      .createQueryBuilder('supplier')
      .where('LOWER(supplier.email) = :email', { email });
    if (exceptId) qb.andWhere('supplier.id != :exceptId', { exceptId });
    if (await qb.getExists()) {
      throw new ConflictException('A supplier with this email already exists');
    }
  }

  /** Maps a concurrent duplicate insert onto the same 409 as the pre-check. */
  private async save(supplier: SupplierEntity): Promise<SupplierEntity> {
    try {
      return await this.repo.save(supplier);
    } catch (error) {
      if ((error as { code?: string })?.code === UNIQUE_VIOLATION) {
        throw new ConflictException(
          'A supplier with this email already exists',
        );
      }
      throw error;
    }
  }
}
