CREATE TABLE "candidates" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"date_of_birth" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deliveries" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"department_id" text NOT NULL,
	"revision" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"last_error" text,
	"delivered_at" timestamp with time zone,
	"alerted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "deliveries_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "departments" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"posts" integer NOT NULL,
	"webhook_url" text NOT NULL,
	"secret" text NOT NULL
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
CREATE TABLE "merit" (
	"revision" integer NOT NULL,
	"applicant_id" uuid NOT NULL,
	"rank" integer NOT NULL,
	"roll_no" text NOT NULL,
	"shift" integer NOT NULL,
	"raw" double precision NOT NULL,
	"normalised" double precision NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"date_of_birth" text NOT NULL,
	"selected_department" text,
	CONSTRAINT "merit_revision_applicant_id_pk" PRIMARY KEY("revision","applicant_id")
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
CREATE TABLE "revisions" (
	"revision" serial PRIMARY KEY NOT NULL,
	"norm_version" integer NOT NULL,
	"reason" text NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"merit_hash" text NOT NULL,
	"total" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "score_entries" (
	"norm_version" integer NOT NULL,
	"applicant_id" uuid NOT NULL,
	"roll_no" text NOT NULL,
	"shift" integer NOT NULL,
	"sheet_id" uuid NOT NULL,
	"key_version" integer NOT NULL,
	"raw" double precision NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"normalised" double precision NOT NULL,
	"explanation" jsonb NOT NULL,
	CONSTRAINT "score_entries_norm_version_applicant_id_pk" PRIMARY KEY("norm_version","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "score_versions" (
	"norm_version" integer PRIMARY KEY NOT NULL,
	"total" integer NOT NULL,
	"reason" text NOT NULL,
	"stats" jsonb NOT NULL,
	"key_versions" jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX "deliveries_due_idx" ON "deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "merit_rank_idx" ON "merit" USING btree ("revision","rank");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("priority","seq") WHERE published_at IS NULL;--> statement-breakpoint
CREATE INDEX "outbox_key_idx" ON "outbox" USING btree ("key");