-- Nothing reads these kinds any more: what was still waiting is closed, not left open forever.
UPDATE "inbox" SET "done_at" = now() WHERE "kind" IN ('app_notice', 'app_digest') AND "done_at" IS NULL;--> statement-breakpoint
ALTER TABLE "iphone_devices" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "iphone_writes" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "iphone_devices" CASCADE;--> statement-breakpoint
DROP TABLE "iphone_writes" CASCADE;--> statement-breakpoint
DROP INDEX "inbox_app_notices_due";