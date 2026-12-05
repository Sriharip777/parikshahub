CREATE TABLE "admit_cards" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"assignment_id" uuid NOT NULL,
	"photo_version" integer NOT NULL,
	"roll_no" text NOT NULL,
	"centre_id" integer NOT NULL,
	"shift" integer NOT NULL,
	"object_key" text NOT NULL,
	"status" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoke_reason" text
);
--> statement-breakpoint
CREATE TABLE "allocation_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"centre_id" integer,
	"status" text NOT NULL,
	"cutoff" timestamp with time zone NOT NULL,
	"centres_snapshot" jsonb,
	"input_hash" text,
	"output_hash" text,
	"allocated" integer,
	"unallocated" integer,
	"requested_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "candidates" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"phone" text NOT NULL,
	"district_prefs" jsonb NOT NULL,
	"needs_ground_floor" boolean NOT NULL,
	"needs_scribe" boolean NOT NULL,
	"applied_at" timestamp with time zone NOT NULL,
	"eligible" boolean DEFAULT false NOT NULL,
	"eligible_since" timestamp with time zone,
	"photo_version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"id" integer PRIMARY KEY NOT NULL,
	"district" integer NOT NULL,
	"name" text NOT NULL,
	"address" text NOT NULL,
	"seats" integer NOT NULL,
	"ground_floor_seats" integer NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"cancelled_at" timestamp with time zone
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
CREATE TABLE "seat_assignments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"centre_id" integer NOT NULL,
	"district" integer NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"capacity" integer NOT NULL,
	"ground_floor_capacity" integer NOT NULL,
	"needs_ground_floor" boolean NOT NULL,
	"roll_no" text NOT NULL,
	"status" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"superseded_at" timestamp with time zone,
	CONSTRAINT "seat_within_capacity" CHECK ("seat_assignments"."seat_no" >= 1 AND "seat_assignments"."seat_no" <= "seat_assignments"."capacity"),
	CONSTRAINT "ground_floor_when_needed" CHECK (NOT "seat_assignments"."needs_ground_floor" OR "seat_assignments"."seat_no" <= "seat_assignments"."ground_floor_capacity"),
	CONSTRAINT "shift_valid" CHECK ("seat_assignments"."shift" BETWEEN 1 AND 3)
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "unallocated" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"reason" text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "card_version_unique" ON "admit_cards" USING btree ("applicant_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "card_one_issued" ON "admit_cards" USING btree ("applicant_id") WHERE status = 'ISSUED';--> statement-breakpoint
CREATE INDEX "candidates_eligible_idx" ON "candidates" USING btree ("eligible");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("priority","seq") WHERE published_at IS NULL;--> statement-breakpoint
CREATE INDEX "outbox_key_idx" ON "outbox" USING btree ("key");--> statement-breakpoint
CREATE UNIQUE INDEX "seat_one_candidate" ON "seat_assignments" USING btree ("centre_id","shift","seat_no") WHERE status = 'ACTIVE';--> statement-breakpoint
CREATE UNIQUE INDEX "candidate_one_seat" ON "seat_assignments" USING btree ("applicant_id") WHERE status = 'ACTIVE';--> statement-breakpoint
CREATE INDEX "seat_assignments_applicant_idx" ON "seat_assignments" USING btree ("applicant_id");--> statement-breakpoint
CREATE INDEX "seat_assignments_centre_idx" ON "seat_assignments" USING btree ("centre_id","status");