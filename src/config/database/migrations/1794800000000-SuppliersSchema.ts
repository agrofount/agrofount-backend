import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Suppliers directory for the admin portal. Email is unique among suppliers
 * that are not soft-deleted, so a deleted supplier's email can be reused.
 */
export class SuppliersSchema1794800000000 implements MigrationInterface {
  name = 'SuppliersSchema1794800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."supplier_type_enum" AS ENUM('manufacturer', 'distributor')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."supplier_status_enum" AS ENUM('pending', 'verified', 'active', 'suspended')`,
    );
    await queryRunner.query(`
      CREATE TABLE "supplier" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "name" character varying NOT NULL,
        "email" character varying NOT NULL,
        "phone" character varying,
        "type" "public"."supplier_type_enum" NOT NULL,
        "status" "public"."supplier_status_enum" NOT NULL DEFAULT 'pending',
        "city" character varying,
        "state" character varying,
        "address" character varying,
        "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP NOT NULL DEFAULT now(),
        "deletedAt" TIMESTAMP,
        CONSTRAINT "PK_supplier_id" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_supplier_email_active" ON "supplier" ("email") WHERE "deletedAt" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_supplier_status" ON "supplier" ("status")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_supplier_type" ON "supplier" ("type")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "supplier"`);
    await queryRunner.query(`DROP TYPE "public"."supplier_status_enum"`);
    await queryRunner.query(`DROP TYPE "public"."supplier_type_enum"`);
  }
}
