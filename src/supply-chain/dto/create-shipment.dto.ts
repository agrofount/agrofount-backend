import { Transform } from 'class-transformer';
import {
  IsDateString,
  IsNumber,
  IsOptional,
  IsPhoneNumber,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateShipmentDto {
  @ApiProperty({
    description: 'Order ID for the shipment',
    example: 'uuid',
  })
  @IsUUID()
  orderId: string;

  @ApiPropertyOptional({
    description: 'Driver ID for the shipment',
    example: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  driverId?: string;

  @ApiPropertyOptional({
    description:
      'Phone number of the driver. The driver is found by phone, or created from it when new. Do not send together with driverId.',
    example: '+2348012345678',
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsPhoneNumber('NG')
  driverPhone?: string;

  @ApiPropertyOptional({
    description:
      'Name for a driver created from driverPhone, or to fill in a missing name on an existing one. Never overwrites an existing name.',
    example: 'Ade Driver',
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(120)
  driverName?: string;

  @ApiPropertyOptional({
    description: 'Supplier the order is shipped from',
    example: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  supplierId?: string;

  @IsOptional()
  @IsString()
  carrierNumber?: string;

  @ApiPropertyOptional({
    description: 'Pickup date for the order',
    example: '2023-12-25',
  })
  @IsDateString()
  @IsOptional()
  estimatedDeliveryDate?: Date;

  @ApiPropertyOptional({
    description: 'Shipping route for the shipment',
    example: 'Ajah',
  })
  @IsOptional()
  @IsString()
  route?: string;

  @ApiProperty({
    description: 'Shipping cost for the shipment',
    example: '5_000',
  })
  @IsNumber()
  cost: number;

  @ApiPropertyOptional({
    description: 'Pickup date for the order',
    example: '2023-12-25',
  })
  @IsOptional()
  @IsDateString()
  deliveredAt?: Date;
}
