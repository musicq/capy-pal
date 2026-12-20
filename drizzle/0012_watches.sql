ALTER TABLE "wakeups" ADD COLUMN "check" text;--> statement-breakpoint
ALTER TABLE "wakeups" ADD COLUMN "every_min" integer;--> statement-breakpoint
ALTER TABLE "wakeups" ADD COLUMN "check_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "wakeups" ADD COLUMN "until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "wakeups" ADD COLUMN "failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "wakeups_checks" ON "wakeups" USING btree ("status","check_at");