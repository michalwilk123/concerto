CREATE TABLE "audio" (
	"id" text PRIMARY KEY NOT NULL,
	"group_id" text NOT NULL,
	"meeting_id" text NOT NULL,
	"name" text NOT NULL,
	"started_by_id" text,
	"started_at" timestamp NOT NULL,
	"ended_at" timestamp,
	"finalized_at" timestamp,
	"duration_sec" integer,
	"file_size" integer,
	"r2_key" text,
	"mime_type" text,
	"status" text DEFAULT 'recording' NOT NULL,
	"partial" boolean DEFAULT false NOT NULL,
	"failure_reason" text,
	"upload_id" text,
	"recorder_session_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "audio" ADD CONSTRAINT "audio_group_id_group_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audio" ADD CONSTRAINT "audio_meeting_id_meeting_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meeting"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audio" ADD CONSTRAINT "audio_started_by_id_user_id_fk" FOREIGN KEY ("started_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audio_group_created_idx" ON "audio" USING btree ("group_id","created_at");--> statement-breakpoint
CREATE INDEX "audio_meeting_status_idx" ON "audio" USING btree ("meeting_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "audio_meeting_active_uq" ON "audio" USING btree ("meeting_id") WHERE "audio"."status" IN ('recording', 'processing');