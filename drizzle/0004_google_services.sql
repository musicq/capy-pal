ALTER TABLE "actions" ADD COLUMN "account" text;--> statement-breakpoint
ALTER TABLE "links" ADD COLUMN "scopes" text;--> statement-breakpoint
UPDATE "actions" SET "account" = "connections"."account"
FROM "connections"
WHERE "actions"."user_id" = "connections"."user_id" AND "connections"."provider" = 'google'
  AND "actions"."tool" = 'gmail_send' AND "actions"."status" = 'pending';
--> statement-breakpoint
UPDATE "actions" SET "status" = 'expired'
WHERE "tool" = 'gmail_send' AND "status" = 'pending' AND "account" IS NULL;
