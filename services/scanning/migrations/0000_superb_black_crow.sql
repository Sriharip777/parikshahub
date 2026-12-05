CREATE TABLE "attendance" (
	"roll_no" text PRIMARY KEY NOT NULL,
	"shift" integer NOT NULL,
	"centre_id" integer NOT NULL,
	"present" boolean NOT NULL,
	"seq" integer NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "batches" (
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"expected_sheets" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "batches_hub_id_batch_id_pk" PRIMARY KEY("hub_id","batch_id")
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	"key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"trace_id" text NOT NULL,
	"queue" text,
	"priority" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "review_items" (
	"sheet_id" uuid PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"status" text NOT NULL,
	"shift" integer,
	"resolution" text,
	"created_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "rolls" (
	"roll_no" text PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"centre_id" integer NOT NULL,
	"active" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sha256" text NOT NULL,
	"image_key" text NOT NULL,
	"roll_no" text,
	"shift" integer,
	"answers" text,
	"source" text,
	"status" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone NOT NULL,
	"forwarded_at" timestamp with time zone,
	CONSTRAINT "sheets_sha256_unique" UNIQUE("sha256")
);
--> statement-breakpoint
CREATE TABLE "shift_closures" (
	"shift" integer PRIMARY KEY NOT NULL,
	"closed_at" timestamp with time zone NOT NULL,
	"sheet_count" integer NOT NULL,
	"forced" boolean NOT NULL,
	"note" text
);
--> statement-breakpoint
CREATE TABLE "uploads" (
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"sheet_no" integer NOT NULL,
	"sha256" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uploads_hub_id_batch_id_sheet_no_pk" PRIMARY KEY("hub_id","batch_id","sheet_no")
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("priority","seq") WHERE published_at IS NULL;--> statement-breakpoint
CREATE INDEX "outbox_key_idx" ON "outbox" USING btree ("key");--> statement-breakpoint
CREATE INDEX "rolls_applicant_idx" ON "rolls" USING btree ("applicant_id");--> statement-breakpoint
CREATE INDEX "sheets_status_idx" ON "sheets" USING btree ("status","shift");--> statement-breakpoint
CREATE UNIQUE INDEX "sheets_one_per_roll" ON "sheets" USING btree ("roll_no") WHERE status IN ('READ','HELD','FORWARDED','FLAGGED_ABSENT','NEEDS_REVIEW') AND roll_no IS NOT NULL;