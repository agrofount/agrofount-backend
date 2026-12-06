import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequiredPermissions } from '../auth/decorator/required-permission.decorator';
import { AdminAuthGuard } from '../auth/guards/admin.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CreateSupplierDto } from './dto/create-supplier.dto';
import { ListSuppliersDto } from './dto/list-suppliers.dto';
import { UpdateSupplierDto } from './dto/update-supplier.dto';
import { SupplierService } from './supplier.service';

@Controller('suppliers')
@ApiTags('suppliers')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AdminAuthGuard, RolesGuard)
export class SupplierController {
  constructor(private readonly supplierService: SupplierService) {}

  @Get()
  @RequiredPermissions('read_suppliers')
  @ApiOperation({ summary: 'List suppliers' })
  findAll(@Query() query: ListSuppliersDto) {
    return this.supplierService.findAll(query);
  }

  // Declared before ':id' so 'stats' is not read as a supplier id.
  @Get('stats')
  @RequiredPermissions('read_suppliers')
  @ApiOperation({ summary: 'Supplier totals by status and type' })
  stats() {
    return this.supplierService.stats();
  }

  @Get(':id')
  @RequiredPermissions('read_suppliers')
  @ApiOperation({ summary: 'Get a supplier' })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.supplierService.findOne(id);
  }

  @Post()
  @RequiredPermissions('create_suppliers')
  @ApiOperation({ summary: 'Create a supplier' })
  create(@Body() dto: CreateSupplierDto) {
    return this.supplierService.create(dto);
  }

  @Patch(':id')
  @RequiredPermissions('update_suppliers')
  @ApiOperation({ summary: 'Update a supplier, including its status' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSupplierDto,
  ) {
    return this.supplierService.update(id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequiredPermissions('delete_suppliers')
  @ApiOperation({ summary: 'Soft-delete a supplier' })
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    await this.supplierService.remove(id);
  }
}
