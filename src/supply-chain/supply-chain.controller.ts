import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  ParseUUIDPipe,
  Patch,
  UseGuards,
  Delete,
} from '@nestjs/common';
import { SupplyChainService } from './supply-chain.service';
import { ShipmentEntity, ShipmentStatus } from './entities/shipment.entity';
import { CurrentUser } from '../utils/decorators/current-user.decorator';
import { AdminEntity } from '../admins/entities/admin.entity';
import { UserEntity } from '../user/entities/user.entity';
import { CreateShipmentDto } from './dto/create-shipment.dto';
import { RequiredPermissions } from '../auth/decorator/required-permission.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminAuthGuard } from '../auth/guards/admin.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ApiBody, ApiResponse } from '@nestjs/swagger';
import { CreateDriverDto } from './dto/create-driver.dto';
import { UpdateDriverDto } from './dto/update-driver.dto';
import { Paginate, Paginated, PaginateQuery } from 'nestjs-paginate';
import { DriverEntity } from './entities/driver.entity';
import { UserAuthGuard } from '../auth/guards/user.guard';

@Controller('supply-chain')
export class SupplyChainController {
  constructor(private readonly supplyChainService: SupplyChainService) {}

  @Post('driver')
  @ApiResponse({
    status: 201,
    description: 'Driver created successfully',
  })
  @ApiResponse({ status: 400, description: 'Invalid input data' })
  @UseGuards(JwtAuthGuard, AdminAuthGuard, RolesGuard)
  @ApiBody({ type: CreateDriverDto })
  @RequiredPermissions('create_drivers')
  async createDriver(
    @Body() body: CreateDriverDto,
    @CurrentUser() user: AdminEntity,
  ) {
    return this.supplyChainService.createDriver(body, user);
  }

  @Get('drivers')
  @UseGuards(JwtAuthGuard, AdminAuthGuard, RolesGuard)
  @RequiredPermissions('read_drivers')
  async listDrivers(
    @Paginate() query: PaginateQuery,
  ): Promise<Paginated<DriverEntity>> {
    return this.supplyChainService.listDrivers(query);
  }

  @Patch('drivers/:id')
  @UseGuards(JwtAuthGuard, AdminAuthGuard, RolesGuard)
  @RequiredPermissions('update_drivers')
  async updateDriver(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateDriverDto,
  ) {
    return this.supplyChainService.updateDriver(id, body);
  }

  @Delete('drivers/:id')
  @UseGuards(JwtAuthGuard, AdminAuthGuard, RolesGuard)
  @RequiredPermissions('delete_drivers')
  async deleteDriver(@Param('id') id: string) {
    return this.supplyChainService.softDeleteDriver(id);
  }

  @Get('shipments')
  @UseGuards(JwtAuthGuard, AdminAuthGuard, RolesGuard)
  @RequiredPermissions('read_shipments')
  async listShipments(
    @Paginate() query: PaginateQuery,
  ): Promise<Paginated<ShipmentEntity>> {
    return this.supplyChainService.listShipments(query);
  }

  @Post('shipments')
  @UseGuards(JwtAuthGuard, AdminAuthGuard, RolesGuard)
  @RequiredPermissions('create_shipments')
  create(
    @Body() createShipmentDto: CreateShipmentDto,
    @CurrentUser() user: AdminEntity,
  ) {
    return this.supplyChainService.createShipment(createShipmentDto, user);
  }

  @Patch('shipment/:id/status')
  @UseGuards(JwtAuthGuard, AdminAuthGuard, RolesGuard)
  @RequiredPermissions('update_shipments')
  async updateShipmentStatus(
    @Param('id') shipmentId: string,
    @Body('status') status: ShipmentStatus,
  ) {
    return this.supplyChainService.updateShipmentStatus(shipmentId, status);
  }

  @Get('order/:orderId/shipments')
  @UseGuards(JwtAuthGuard, UserAuthGuard)
  async getShipmentsByOrder(
    @Param('orderId') orderId: string,
    @CurrentUser() user: UserEntity,
  ) {
    return this.supplyChainService.getShipmentsByOrder(orderId, user);
  }

  @Get('admin/order/:orderId/shipments')
  @UseGuards(JwtAuthGuard, AdminAuthGuard, RolesGuard)
  @RequiredPermissions('read_shipments')
  async getShipmentsByOrderForAdmin(
    @Param('orderId') orderId: string,
    @CurrentUser() admin: AdminEntity,
  ) {
    return this.supplyChainService.getShipmentsByOrder(orderId, admin);
  }
}
