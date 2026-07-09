ALTER TABLE "meeting" ADD COLUMN "files_folder_id" text;--> statement-breakpoint
ALTER TABLE "meeting" ADD CONSTRAINT "meeting_files_folder_id_folder_id_fk" FOREIGN KEY ("files_folder_id") REFERENCES "public"."folder"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "meeting_files_folder_idx" ON "meeting" USING btree ("files_folder_id");