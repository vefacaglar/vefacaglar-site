ALTER TABLE "games" ADD COLUMN "igdb_scores_index_token" uuid;
--> statement-breakpoint
-- Refresh edits to existing IGDB games independently of ascending-ID discovery.
INSERT INTO "recurring_jobs" ("id", "type", "cron", "payload", "enabled")
VALUES ('catalog.games.scores.refresh', 'catalog.games.scores.refresh', '30 4 * * *', '{}'::jsonb, true)
ON CONFLICT ("id") DO NOTHING;
