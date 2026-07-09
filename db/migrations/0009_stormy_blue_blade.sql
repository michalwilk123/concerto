CREATE TABLE "calendar_event" (
	"id" text PRIMARY KEY NOT NULL,
	"group_id" text,
	"title" text NOT NULL,
	"description" text,
	"type" text DEFAULT 'other' NOT NULL,
	"location" text,
	"external_link" text,
	"meeting_id" text,
	"is_all_day" boolean DEFAULT false NOT NULL,
	"start_at" timestamp NOT NULL,
	"end_at" timestamp NOT NULL,
	"timezone" text NOT NULL,
	"rrule" text,
	"created_by_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "calendar_event_exception" (
	"id" text PRIMARY KEY NOT NULL,
	"event_id" text NOT NULL,
	"occurrence_start" timestamp NOT NULL,
	"is_cancelled" boolean DEFAULT false NOT NULL,
	"new_start_at" timestamp,
	"new_end_at" timestamp,
	"new_title" text,
	"new_description" text,
	"new_location" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "meeting_participant" (
	"id" text PRIMARY KEY NOT NULL,
	"meeting_id" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "meeting" ADD COLUMN "access_policy" text DEFAULT 'signed_in' NOT NULL;--> statement-breakpoint
ALTER TABLE "meeting" ADD COLUMN "entry_policy" text DEFAULT 'after_host' NOT NULL;--> statement-breakpoint
ALTER TABLE "meeting" ADD COLUMN "scheduled_start" timestamp;--> statement-breakpoint
ALTER TABLE "meeting" ADD COLUMN "scheduled_end" timestamp;--> statement-breakpoint
ALTER TABLE "meeting" ADD COLUMN "schedule_timezone" text;--> statement-breakpoint
ALTER TABLE "calendar_event" ADD CONSTRAINT "calendar_event_group_id_group_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_event" ADD CONSTRAINT "calendar_event_meeting_id_meeting_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meeting"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_event" ADD CONSTRAINT "calendar_event_created_by_id_user_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_event_exception" ADD CONSTRAINT "calendar_event_exception_event_id_calendar_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."calendar_event"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_participant" ADD CONSTRAINT "meeting_participant_meeting_id_meeting_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meeting"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_participant" ADD CONSTRAINT "meeting_participant_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "calendar_event_group_idx" ON "calendar_event" USING btree ("group_id");--> statement-breakpoint
CREATE UNIQUE INDEX "calendar_event_exception_event_occurrence_uq" ON "calendar_event_exception" USING btree ("event_id","occurrence_start");--> statement-breakpoint
CREATE UNIQUE INDEX "meeting_participant_meeting_user_uq" ON "meeting_participant" USING btree ("meeting_id","user_id");--> statement-breakpoint
UPDATE "meeting" SET "access_policy" = CASE WHEN "is_public" THEN 'link' ELSE 'signed_in' END;--> statement-breakpoint
ALTER TABLE "meeting" DROP COLUMN "is_public";