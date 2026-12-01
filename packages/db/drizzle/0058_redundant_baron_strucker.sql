ALTER TABLE "user_tv_series_preferences" ADD COLUMN "saved" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user_tv_series_preferences" ADD COLUMN "saved_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "user_tv_series_preferences" ADD CONSTRAINT "user_tv_series_preferences_saved_version" CHECK ("user_tv_series_preferences"."saved_version" >= 0);