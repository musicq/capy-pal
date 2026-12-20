-- A direct SQL migration must also preserve undelivered notices. openDb transfers them first.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM phone_notices WHERE stage IN ('new', 'digest'))
     OR EXISTS (SELECT 1 FROM inbox WHERE starts_with(id, 'inb_phone_notice_') AND done_at IS NULL)
  THEN RAISE EXCEPTION 'Pending iPhone notifications must first be transferred to their assigned computers';
  END IF;
END $$;
--> statement-breakpoint
DELETE FROM inbox WHERE starts_with(id, 'inb_phone_notice_');
--> statement-breakpoint
DROP TABLE "phone_notices";
--> statement-breakpoint
CREATE INDEX "inbox_app_notices_due" ON "inbox" USING btree ("at","user_id") WHERE turn_id is null and kind in ('app_notice','app_digest');
