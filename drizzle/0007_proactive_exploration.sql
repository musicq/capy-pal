ALTER TABLE "users" ADD COLUMN "explore_hour" integer DEFAULT 11;--> statement-breakpoint
ALTER TABLE "wakeups" ADD COLUMN "follow_up" boolean DEFAULT false NOT NULL;