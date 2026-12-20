CREATE TABLE "phone_notices" (
	"id" text PRIMARY KEY NOT NULL,
	"device_id" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"stage" text NOT NULL,
	"app" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"time_sensitive" boolean NOT NULL
);
--> statement-breakpoint
ALTER TABLE "iphone_devices" ADD COLUMN "receipt_hash" text;--> statement-breakpoint
ALTER TABLE "iphone_devices" ADD COLUMN "received_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "iphone_devices" ADD COLUMN "notification_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "phone_notices" ADD CONSTRAINT "phone_notices_device_id_iphone_devices_device_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."iphone_devices"("device_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "phone_notices_queue" ON "phone_notices" USING btree ("stage","received_at");--> statement-breakpoint
CREATE INDEX "phone_notices_device" ON "phone_notices" USING btree ("device_id");--> statement-breakpoint
ALTER TABLE "iphone_devices" ADD CONSTRAINT "iphone_devices_receipt_hash_unique" UNIQUE("receipt_hash");