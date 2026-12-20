ALTER TABLE "users" ADD COLUMN "explore" boolean DEFAULT true NOT NULL;--> statement-breakpoint
UPDATE "users" SET "explore" = ("explore_hour" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "explore_hour";
