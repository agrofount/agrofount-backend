import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Shipments record the supplier they ship from, and a driver can exist with
 * only a phone number (created while shipping an order, filled in later).
 */
export class ShipmentSupplierDriverName1794800100000
  implements MigrationInterface
{
  name = 'ShipmentSupplierDriverName1794800100000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "shipment" ADD "supplierId" uuid`);
    await queryRunner.query(
      `ALTER TABLE "shipment" ADD CONSTRAINT "FK_shipment_supplier" FOREIGN KEY ("supplierId") REFERENCES "supplier"("id") ON DELETE SET NULL ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "drivers" ALTER COLUMN "name" DROP NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "drivers" SET "name" = "phone" WHERE "name" IS NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "drivers" ALTER COLUMN "name" SET NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "shipment" DROP CONSTRAINT "FK_shipment_supplier"`,
    );
    await queryRunner.query(`ALTER TABLE "shipment" DROP COLUMN "supplierId"`);
  }
}
