CREATE TABLE "campaign_recipients" (
	"revision" integer NOT NULL,
	"applicant_id" uuid NOT NULL,
	CONSTRAINT "campaign_recipients_revision_applicant_id_pk" PRIMARY KEY("revision","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "campaigns" (
	"revision" integer PRIMARY KEY NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"total" integer NOT NULL,
	"sms_share_permille" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "contacts" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"phone" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "delivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "is_fallback" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "notifications_send_idx" ON "notifications" USING btree ("channel","status","not_before");--> statement-breakpoint
CREATE INDEX "notifications_key_idx" ON "notifications" USING btree ("notification_key","status");