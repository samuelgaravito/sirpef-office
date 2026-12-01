CREATE TABLE "document_export_unlocks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_hash" text NOT NULL,
	"document_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"unlocked_at" timestamp with time zone,
	"grant_expires_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	"device_id" uuid,
	"ip" text,
	"user_agent" text,
	"mobile_ip" text,
	"mobile_user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "document_export_unlocks" ADD CONSTRAINT "document_export_unlocks_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_export_unlocks" ADD CONSTRAINT "document_export_unlocks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_export_unlocks" ADD CONSTRAINT "document_export_unlocks_device_id_mobile_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."mobile_devices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "document_export_unlocks_token_idx" ON "document_export_unlocks" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "document_export_unlocks_document_idx" ON "document_export_unlocks" USING btree ("document_id");--> statement-breakpoint
CREATE INDEX "document_export_unlocks_session_idx" ON "document_export_unlocks" USING btree ("user_id","document_id","session_id");--> statement-breakpoint
CREATE INDEX "document_export_unlocks_expires_idx" ON "document_export_unlocks" USING btree ("expires_at");