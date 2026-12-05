CREATE TABLE "key_stages" (
	"shift" integer PRIMARY KEY NOT NULL,
	"stage" text NOT NULL,
	"version" integer NOT NULL,
	"provisional" jsonb
);
--> statement-breakpoint
CREATE TABLE "objections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"question_no" integer NOT NULL,
	"claim" text NOT NULL,
	"status" text NOT NULL,
	"decided_key_version" integer,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
DROP INDEX "fee_orders_one_active";--> statement-breakpoint
DROP INDEX "fee_orders_one_paid";--> statement-breakpoint
DROP INDEX "outbox_unpublished_idx";--> statement-breakpoint
ALTER TABLE "applicants" ADD COLUMN "district_prefs" jsonb DEFAULT '[1,2,3]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "applicants" ADD COLUMN "needs_ground_floor" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "applicants" ADD COLUMN "needs_scribe" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "applicants" ADD COLUMN "photo_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "fee_orders" ADD COLUMN "purpose" text DEFAULT 'EXAM_FEE' NOT NULL;--> statement-breakpoint
ALTER TABLE "fee_orders" ADD COLUMN "objection_id" uuid;--> statement-breakpoint
ALTER TABLE "fee_orders" ADD COLUMN "refund_reason" text;--> statement-breakpoint
ALTER TABLE "outbox" ADD COLUMN "queue" text;--> statement-breakpoint
ALTER TABLE "outbox" ADD COLUMN "priority" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "objections" ADD CONSTRAINT "objections_applicant_id_applicants_id_fk" FOREIGN KEY ("applicant_id") REFERENCES "public"."applicants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "objection_once_per_question" ON "objections" USING btree ("applicant_id","shift","question_no");--> statement-breakpoint
CREATE UNIQUE INDEX "objection_orders_one_active" ON "fee_orders" USING btree ("objection_id") WHERE purpose = 'OBJECTION' AND status IN ('CREATED','PENDING','PAID');--> statement-breakpoint
CREATE INDEX "outbox_key_idx" ON "outbox" USING btree ("key");--> statement-breakpoint
CREATE UNIQUE INDEX "fee_orders_one_active" ON "fee_orders" USING btree ("applicant_id") WHERE purpose = 'EXAM_FEE' AND status IN ('CREATED','PENDING','PAID');--> statement-breakpoint
CREATE UNIQUE INDEX "fee_orders_one_paid" ON "fee_orders" USING btree ("applicant_id") WHERE purpose = 'EXAM_FEE' AND status = 'PAID';--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("priority","seq") WHERE published_at IS NULL;