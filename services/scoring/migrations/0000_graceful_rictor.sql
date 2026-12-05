CREATE TABLE "answer_keys" (
	"shift" integer NOT NULL,
	"version" integer NOT NULL,
	"stage" text NOT NULL,
	"answers" jsonb NOT NULL,
	"changes" jsonb NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	CONSTRAINT "answer_keys_shift_version_pk" PRIMARY KEY("shift","version")
);
--> statement-breakpoint
CREATE TABLE "final_scores" (
	"norm_version" integer NOT NULL,
	"applicant_id" uuid NOT NULL,
	"sheet_id" uuid NOT NULL,
	"roll_no" text NOT NULL,
	"shift" integer NOT NULL,
	"key_version" integer NOT NULL,
	"raw" double precision NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"normalised" double precision NOT NULL,
	"explanation" jsonb NOT NULL,
	CONSTRAINT "final_scores_norm_version_applicant_id_pk" PRIMARY KEY("norm_version","applicant_id")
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
CREATE TABLE "norm_versions" (
	"version" serial PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"key_versions" jsonb NOT NULL,
	"shift_stats" jsonb NOT NULL,
	"overall" jsonb NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "norm_versions_run_id_unique" UNIQUE("run_id")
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
CREATE TABLE "scores" (
	"sheet_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"key_version" integer NOT NULL,
	"raw" double precision NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"dropped" integer NOT NULL,
	"scored_at" timestamp with time zone NOT NULL,
	CONSTRAINT "scores_sheet_id_key_version_pk" PRIMARY KEY("sheet_id","key_version")
);
--> statement-breakpoint
CREATE TABLE "scoring_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"key_versions" jsonb NOT NULL,
	"reason" text NOT NULL,
	"stats_bug" jsonb,
	"status" text NOT NULL,
	"total" integer NOT NULL,
	"norm_version" integer,
	"created_at" timestamp with time zone NOT NULL,
	"last_progress_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"sheet_id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"roll_no" text NOT NULL,
	"shift" integer NOT NULL,
	"answers" text NOT NULL,
	"image_key" text NOT NULL,
	"source" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shift_status" (
	"shift" integer PRIMARY KEY NOT NULL,
	"complete" boolean NOT NULL,
	"sheet_count" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("priority","seq") WHERE published_at IS NULL;--> statement-breakpoint
CREATE INDEX "outbox_key_idx" ON "outbox" USING btree ("key");--> statement-breakpoint
CREATE INDEX "scores_shift_version_idx" ON "scores" USING btree ("shift","key_version");--> statement-breakpoint
CREATE UNIQUE INDEX "one_sheet_per_candidate" ON "sheets" USING btree ("applicant_id");--> statement-breakpoint
CREATE INDEX "sheets_shift_idx" ON "sheets" USING btree ("shift");