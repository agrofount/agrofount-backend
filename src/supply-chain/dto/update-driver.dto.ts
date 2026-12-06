import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsOptional,
  IsPhoneNumber,
  IsString,
  MaxLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class UpdateDriverDto {
  @ApiPropertyOptional({ example: 'Ade Driver' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional({ example: '+2348012345678' })
  @IsOptional()
  @Transform(trim)
  @IsPhoneNumber('NG')
  phone?: string;

  @ApiPropertyOptional({ example: 'ABC123456' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(60)
  licenseNumber?: string;

  @ApiPropertyOptional({ example: 'Lagos' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  mainLocation?: string;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  available?: boolean;
}
