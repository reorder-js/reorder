import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261211194352 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "dunning_case" add column if not exists "discount_applied_at" timestamptz null, add column if not exists "discount_percentage" integer null, add column if not exists "discount_amount" numeric null, add column if not exists "discount_source" text check ("discount_source" in ('automatic_final_attempt', 'manual')) null, add column if not exists "discount_credit_line_id" text null, add column if not exists "raw_discount_amount" jsonb null;`);

    this.addSql(`alter table if exists "dunning_attempt" add column if not exists "charged_amount" numeric null, add column if not exists "discount_applied" boolean not null default false, add column if not exists "customer_notified_at" timestamptz null, add column if not exists "notification_error" text null, add column if not exists "raw_charged_amount" jsonb null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "dunning_case" drop column if exists "discount_applied_at", drop column if exists "discount_percentage", drop column if exists "discount_amount", drop column if exists "discount_source", drop column if exists "discount_credit_line_id", drop column if exists "raw_discount_amount";`);

    this.addSql(`alter table if exists "dunning_attempt" drop column if exists "charged_amount", drop column if exists "discount_applied", drop column if exists "customer_notified_at", drop column if exists "notification_error", drop column if exists "raw_charged_amount";`);
  }

}
