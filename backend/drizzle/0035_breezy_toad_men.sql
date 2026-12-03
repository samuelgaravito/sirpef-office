CREATE TABLE "message_approver_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"message_id" uuid NOT NULL,
	"from_user_id" uuid,
	"to_user_id" uuid,
	"actor_id" uuid,
	"action" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "office_signers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"office_id" uuid,
	"user_id" uuid NOT NULL,
	"kind" text DEFAULT 'office' NOT NULL,
	"valid_from" timestamp with time zone DEFAULT now() NOT NULL,
	"valid_to" timestamp with time zone,
	"created_by" uuid,
	"ended_reason" text
);
--> statement-breakpoint
CREATE TABLE "offices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"sva_ministerio_id" integer,
	"parent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "document_messages" ADD COLUMN "approver_id" uuid;--> statement-breakpoint
ALTER TABLE "document_messages" ADD COLUMN "sender_office_id" uuid;--> statement-breakpoint
ALTER TABLE "document_messages" ADD COLUMN "sender_office_name" text;--> statement-breakpoint
ALTER TABLE "document_messages" ADD COLUMN "assigned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document_messages" ADD COLUMN "assignment_source" text DEFAULT 'sender' NOT NULL;--> statement-breakpoint
ALTER TABLE "document_messages" ADD COLUMN "cancelled_by" uuid;--> statement-breakpoint
ALTER TABLE "document_messages" ADD COLUMN "cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document_messages" ADD COLUMN "cancel_reason" text;--> statement-breakpoint
ALTER TABLE "signature_challenges" ADD COLUMN "approver_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "office_id" uuid;--> statement-breakpoint
ALTER TABLE "message_approver_events" ADD CONSTRAINT "message_approver_events_message_id_document_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."document_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_approver_events" ADD CONSTRAINT "message_approver_events_from_user_id_users_id_fk" FOREIGN KEY ("from_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_approver_events" ADD CONSTRAINT "message_approver_events_to_user_id_users_id_fk" FOREIGN KEY ("to_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_approver_events" ADD CONSTRAINT "message_approver_events_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "office_signers" ADD CONSTRAINT "office_signers_office_id_offices_id_fk" FOREIGN KEY ("office_id") REFERENCES "public"."offices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "office_signers" ADD CONSTRAINT "office_signers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "office_signers" ADD CONSTRAINT "office_signers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "message_approver_events_message_idx" ON "message_approver_events" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "office_signers_office_idx" ON "office_signers" USING btree ("office_id");--> statement-breakpoint
CREATE INDEX "office_signers_user_idx" ON "office_signers" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "office_signers_office_active_idx" ON "office_signers" USING btree ("office_id","user_id") WHERE "office_signers"."valid_to" is null and "office_signers"."kind" = 'office';--> statement-breakpoint
CREATE UNIQUE INDEX "office_signers_backup_active_idx" ON "office_signers" USING btree ("user_id") WHERE "office_signers"."valid_to" is null and "office_signers"."kind" = 'backup';--> statement-breakpoint
CREATE UNIQUE INDEX "offices_name_lower_idx" ON "offices" USING btree (lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "offices_sva_ministerio_idx" ON "offices" USING btree ("sva_ministerio_id") WHERE "offices"."sva_ministerio_id" is not null;--> statement-breakpoint
CREATE INDEX "offices_parent_idx" ON "offices" USING btree ("parent_id");--> statement-breakpoint
ALTER TABLE "document_messages" ADD CONSTRAINT "document_messages_approver_id_users_id_fk" FOREIGN KEY ("approver_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_messages" ADD CONSTRAINT "document_messages_sender_office_id_offices_id_fk" FOREIGN KEY ("sender_office_id") REFERENCES "public"."offices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_messages" ADD CONSTRAINT "document_messages_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signature_challenges" ADD CONSTRAINT "signature_challenges_approver_id_users_id_fk" FOREIGN KEY ("approver_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_office_id_offices_id_fk" FOREIGN KEY ("office_id") REFERENCES "public"."offices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_messages_approver_pending_idx" ON "document_messages" USING btree ("approver_id") WHERE "document_messages"."status" = 'pending_approval';--> statement-breakpoint
CREATE INDEX "users_office_idx" ON "users" USING btree ("office_id");