-- Data-preserving step: general (platform-wide) events are being removed
-- entirely (calendar_event.group_id becomes NOT NULL). Drop them first so
-- the NOT NULL constraint below can be applied. calendar_event_exception
-- rows for these events cascade-delete automatically (existing FK).
DELETE FROM "calendar_event" WHERE "group_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "calendar_event" ADD COLUMN "duration_minutes" integer DEFAULT 60 NOT NULL;
--> statement-breakpoint
ALTER TABLE "calendar_event" ADD COLUMN "color" text DEFAULT 'violet' NOT NULL;
--> statement-breakpoint
ALTER TABLE "calendar_event_exception" ADD COLUMN "new_duration_minutes" integer;
--> statement-breakpoint
ALTER TABLE "meeting" ADD COLUMN "scheduled_duration_minutes" integer;
--> statement-breakpoint
UPDATE "calendar_event" SET "duration_minutes" = GREATEST(15, LEAST(1440, CEIL(EXTRACT(EPOCH FROM ("end_at" - "start_at"))/60.0)));
--> statement-breakpoint
UPDATE "calendar_event_exception" SET "new_duration_minutes" = GREATEST(15, LEAST(1440, CEIL(EXTRACT(EPOCH FROM ("new_end_at" - COALESCE("new_start_at", "occurrence_start")))/60.0))) WHERE "new_end_at" IS NOT NULL;
--> statement-breakpoint
UPDATE "meeting" SET "scheduled_duration_minutes" = CASE WHEN "scheduled_start" IS NOT NULL AND "scheduled_end" IS NOT NULL AND "scheduled_end" > "scheduled_start" THEN LEAST(1440, CEIL(EXTRACT(EPOCH FROM ("scheduled_end" - "scheduled_start"))/60.0)) WHEN "scheduled_start" IS NOT NULL THEN 60 ELSE NULL END;
--> statement-breakpoint
ALTER TABLE "calendar_event" DROP COLUMN "end_at";
--> statement-breakpoint
ALTER TABLE "calendar_event" DROP COLUMN "is_all_day";
--> statement-breakpoint
ALTER TABLE "calendar_event_exception" DROP COLUMN "new_end_at";
--> statement-breakpoint
ALTER TABLE "meeting" DROP COLUMN "scheduled_end";
--> statement-breakpoint
ALTER TABLE "meeting" DROP COLUMN "entry_policy";
--> statement-breakpoint
ALTER TABLE "calendar_event" ALTER COLUMN "group_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "calendar_event" ADD CONSTRAINT "calendar_event_duration_minutes_check" CHECK ("calendar_event"."duration_minutes" >= 15 and "calendar_event"."duration_minutes" <= 1440);
--> statement-breakpoint
ALTER TABLE "calendar_event_exception" ADD CONSTRAINT "calendar_event_exception_new_duration_minutes_check" CHECK ("calendar_event_exception"."new_duration_minutes" is null or ("calendar_event_exception"."new_duration_minutes" >= 15 and "calendar_event_exception"."new_duration_minutes" <= 1440));
--> statement-breakpoint
ALTER TABLE "meeting" ADD CONSTRAINT "meeting_scheduled_duration_minutes_check" CHECK ("meeting"."scheduled_duration_minutes" is null or ("meeting"."scheduled_duration_minutes" > 0 and "meeting"."scheduled_duration_minutes" <= 1440));
