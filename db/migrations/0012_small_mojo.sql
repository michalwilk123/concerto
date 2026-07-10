DROP INDEX "audio_meeting_active_uq";--> statement-breakpoint
CREATE UNIQUE INDEX "audio_meeting_active_uq" ON "audio" USING btree ("meeting_id") WHERE "audio"."status" = 'recording';