CREATE TABLE "operational_error" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"bucket_start" timestamp with time zone NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"severity" text NOT NULL,
	"source" text NOT NULL,
	"event" text NOT NULL,
	"fingerprint" text NOT NULL,
	"error_class" text,
	"error_code" text,
	"message" text NOT NULL,
	"stack" text,
	"group_id" text,
	"meeting_id" text,
	"audio_id" text,
	"user_id" text,
	"request_id" text,
	"context" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurrence_count" bigint DEFAULT 1 NOT NULL,
	"release" text,
	"resolved_at" timestamp with time zone,
	"resolved_by" text,
	CONSTRAINT "operational_error_severity_check" CHECK ("operational_error"."severity" in ('warning','error','fatal'))
);
--> statement-breakpoint
CREATE TABLE "subsystem_heartbeat" (
	"subsystem" text PRIMARY KEY NOT NULL,
	"process_started_at" timestamp with time zone NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"last_duration_ms" integer,
	"last_error_id" bigint
);
--> statement-breakpoint
CREATE UNIQUE INDEX "operational_error_fingerprint_bucket_uq" ON "operational_error" USING btree ("fingerprint","bucket_start");--> statement-breakpoint
CREATE INDEX "operational_error_unresolved_idx" ON "operational_error" USING btree ("last_seen_at" DESC NULLS LAST) WHERE "operational_error"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX "operational_error_source_event_idx" ON "operational_error" USING btree ("source","event","last_seen_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "operational_error_audio_idx" ON "operational_error" USING btree ("audio_id","last_seen_at" DESC NULLS LAST);