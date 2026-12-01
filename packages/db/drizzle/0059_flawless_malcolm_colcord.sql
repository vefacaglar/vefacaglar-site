CREATE TABLE "tv_crew" (
	"series_id" integer NOT NULL,
	"person_id" uuid NOT NULL,
	"role" varchar(120) NOT NULL,
	"source_url" text NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	CONSTRAINT "tv_crew_series_id_person_id_role_pk" PRIMARY KEY("series_id","person_id","role")
);
--> statement-breakpoint
ALTER TABLE "movies" ADD COLUMN "credits_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tv_series" ADD COLUMN "crew_complete" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tv_crew" ADD CONSTRAINT "tv_crew_series_id_tv_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."tv_series"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tv_crew" ADD CONSTRAINT "tv_crew_person_id_movie_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."movie_people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tv_crew_person_idx" ON "tv_crew" USING btree ("person_id");