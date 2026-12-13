ALTER TABLE "activity_blocks" ALTER COLUMN "position" SET DATA TYPE double precision;--> statement-breakpoint
ALTER TABLE "trips" ADD COLUMN "currency" text DEFAULT 'INR' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "trip_members_trip_user_idx" ON "trip_members" USING btree ("trip_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "vote_responses_vote_user_idx" ON "vote_responses" USING btree ("vote_id","user_id");