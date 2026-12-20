CREATE TABLE "iphone_devices" (
	"user_id" text PRIMARY KEY NOT NULL,
	"pair_hash" text,
	"pair_expires_at" timestamp with time zone,
	"device_id" text,
	"token_hash" text,
	"revision" integer DEFAULT 0 NOT NULL,
	"snapshot" jsonb,
	CONSTRAINT "iphone_devices_pair_hash_unique" UNIQUE("pair_hash"),
	CONSTRAINT "iphone_devices_device_id_unique" UNIQUE("device_id"),
	CONSTRAINT "iphone_devices_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "iphone_writes" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"device_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "iphone_devices" ADD CONSTRAINT "iphone_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "iphone_writes" ADD CONSTRAINT "iphone_writes_user_id_iphone_devices_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."iphone_devices"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "iphone_writes_device" ON "iphone_writes" USING btree ("user_id","device_id","status","created_at");