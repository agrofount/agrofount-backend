import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsNumber, IsOptional, IsPositive } from 'class-validator';

export class ConfirmTransferReceivedDto {
  @ApiPropertyOptional({
    description:
      'Total amount received so far for this payment, not just this instalment. Omit to confirm the full amount. Less than the amount due records a partial payment; the admin confirms again later with the new total (or no amount for the full balance).',
    example: 30000,
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  amountPaid?: number;
}
