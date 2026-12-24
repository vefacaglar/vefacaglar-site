# Background jobs worker

A small, Hangfire-style background job system. The API enqueues jobs, a separate
Rust worker (`apps/worker`) executes them, and the dashboard shows live progress.
Postgres is the only queue/backing store (no Redis).

```
dashboard (apps/web) ──HTTP──▶ api (apps/api) ──INSERT + pg_notify('jobs')──▶ Postgres
                                                                        ▲
                                     apps/worker (Rust) ── LISTEN / poll, claim, run, checkpoint
```

Search jobs include `search.reindex` (full rebuild), `search.sync` (heal
missing or outdated indexes), and `search.movies.sync` (movie and people
indexes). Game and movie catalog maintenance also runs as registered jobs.
`search.reindex`, `search.sync`, and `catalog.popularity.refresh` share the
`search.index` concurrency key. `search.movies.sync` has a separate
`search.movies.index` key. An active movie sync remains unique by type across
legacy and current keys during deployment; bounded successors use the current key. See
[search](search-meilisearch.md), [movie search](movie-search.md), and
[movie catalog](movies-catalog.md) for each job’s scope and schedule.

## Database (owned by `packages/db`, Drizzle schema + generated migration)

### `jobs`
| column | type | notes |
|---|---|---|
| id | uuid pk default gen_random_uuid() | |
| type | text not null | e.g. `search.reindex` |
| status | text not null default `'queued'` | `queued` \| `running` \| `succeeded` \| `failed` \| `cancelled` |
| payload | jsonb not null default `{}` | validated per type by the API |
| progress | jsonb not null default `{}` | `{ phase?: string, processed?: number, total?: number, message?: string }` |
| checkpoint | jsonb null | opaque to the API; owned by the job handler |
| concurrency_key | text null | partial UNIQUE index where status in (`queued`,`running`) — at most one active job per key |
| cancel_requested | boolean not null default false | |
| attempts | integer not null default 0 | incremented on claim |
| max_attempts | integer not null default 3 | |
| run_at | timestamptz not null default now() | |
| locked_by | text null | worker id |
| locked_at, heartbeat_at | timestamptz null | |
| started_at, finished_at | timestamptz null | |
| error | text null | last error message |
| recurring_job_id | text null fk → recurring_jobs.id on delete set null | |
| created_by | uuid null fk → users.id on delete set null | |
| created_at, updated_at | timestamptz not null default now() | |

Indexes: `(status, run_at)`, `(type, created_at desc)`, partial unique on `concurrency_key`.

### `job_logs`
`id bigserial pk`, `job_id uuid not null fk → jobs.id on delete cascade`, `level text not null` (`info`|`warn`|`error`), `message text not null`, `created_at timestamptz not null default now()`. Index `(job_id, id)`.

### `recurring_jobs`
Registered jobs (Hangfire's "recurring jobs", but the schedule is optional).
`id text pk` (= the job type for built-ins, e.g. `search.reindex`), `type text not null`, `cron text null` (5-field, UTC; **null = manual-only registered job**), `payload jsonb not null default {}`, `enabled boolean not null default true`, `next_run_at timestamptz null` (null = worker recomputes; always null while `cron` is null), `last_enqueued_at timestamptz null`, `last_job_id uuid null`, `created_at`, `updated_at`.

Migration `packages/db/drizzle/0023_magical_storm.sql` originally seeded `search.reindex` and `search.sync` with `cron = null`, `payload = {}`, and `enabled = true`. Migration `0044_schedule_search_sync.sql` later scheduled `search.sync` hourly at minute 17. The same migration moves the history of the former `search.reindex.daily` row to `search.reindex` and deletes that row. The worker does **not** seed registered jobs.

`0026_catalog_popularity_job.sql` originally registered `catalog.popularity.refresh` with
`cron = '15 7 * * *'`, payload `{}`, initially disabled, and `0030_massive_chameleon.sql` / `0033_chunky_baron_strucker.sql` registered `catalog.movies.popularity.refresh` (manual-only, disabled) and `search.movies.sync` (`*/5 * * * *`, disabled). Migration `0046_schedule_popularity_jobs.sql` enables the default schedules: `catalog.movies.popularity.refresh` daily at `50 5 * * *` UTC, `catalog.popularity.refresh` daily at `52 6 * * *` UTC (updating unscheduled or default `15 7 * * *` rows), and `search.movies.sync` at its default `*/5 * * * *` UTC cron, while preserving any administrator-customized cron expressions. Configure `IGDB_CLIENT_ID` and `IGDB_CLIENT_SECRET` in the worker environment for `catalog.popularity.refresh`. A null `next_run_at` causes the worker to compute the next occurrence on the next scheduler tick.

Migration `0050_living_miek` moves only the previous default movie popularity cron to `15 8 * * *` UTC and the daily movie index default to `30 8 * * *` UTC, following TMDB's 08:00 UTC export publication window. Custom schedules and enabled status are preserved. The movie popularity child has an eight-minute ceiling and combines independently retained TMDB, Netflix and Wikipedia evidence. See [movie popularity](movie-interest.md) for source windows, identity rules, cooldowns and the incremental score publication contract.

### `workers`
`id text pk` (worker id), `hostname text not null`, `version text not null`, `started_at timestamptz not null`, `last_seen_at timestamptz not null`, `concurrency integer`, `active_jobs integer` (both null for older worker versions). Online = `last_seen_at` within 30 s. Maintenance removes rows last seen more than one hour ago, except workers still holding a running job. Jobs/logs retain their history independently of worker rows.

## Work ownership

Except for the two jobs below, every new or redesigned job owns its assigned work end to end under one `jobs.id`.
Pagination and batching happen inside the run. Ordinary remaining work must never
be handed to a successor job or trigger a change to another registration's
`next_run_at`. Independent import, ranking, enrichment and search tasks run from
their own explicit schedules. Durable checkpoints, transient retry, cancellation
and resuming the same ID after shutdown or lease recovery are supported.

**Approved hand-off exception.** `catalog.tv-series.sync` and
`catalog.tv-series.cast.refresh` process one bounded slice (150 s of work, killed
after 210 s) and enqueue a successor job while their durable queue has due work. A
full round needs many hours of TVmaze requests. The retry budget applies to each
slice, so one provider error cannot fail hours of work. The hand-off rules are:

- The success of a slice and its successor commit in one transaction
  (`mark_succeeded_with_continuation`). A late cancellation wins and creates no successor.
- The successor holds the concurrency key while it waits (at least 30 s), so a
  second chain cannot start.
- The Node child prints `result {"hasMore","progressMade","deferred","nextRunAt"}`.
  `deferred` means that a TVmaze cooldown left no time for any work. Its successor
  starts at `nextRunAt` and keeps the failed attempts of the chain
  (`mark_deferred`), so an outage still ends in a failed job.
- See [TVmaze failures](tv-series.md#tvmaze-failures) for the rules within a slice.

The TV search run persists its finite work membership and progress in
`tv_job_campaigns` / `tv_job_campaign_items`, and the popularity run records its
completion there. Their Node children receive `VEFA_JOB_ID` and
`VEFA_JOB_WORKER_ID`; campaign writes are fenced by the held job lease. These two
have no total runtime deadline and cannot request successor creation.

The existing movie English-title and movie-search continuation paths retain their
legacy behavior. They are not an approved template for
new or redesigned jobs. Ordinary movie catalog sync keeps its existing runtime
policy. No other domain's runtime or schedule is changed by the TV lifecycle fix.

## Worker semantics (`apps/worker`)

One production process runs independent handlers asynchronously. `WORKER_CONCURRENCY`
sets its slots and managed deployment admission target, defaulting to **4**. Set a
positive integer in `WORKER_ENV` / `worker.env` and deploy to change it. Claims
share a transaction advisory lock and count all running jobs from a fresh READ
COMMITTED snapshot, including retiring generations. A lower target waits for
already-running jobs to finish. Deployment acknowledges old-generation drain
before activating the new configuration. Unmanaged workers sharing the same
database must use the same target. Cancellation continues using capacity until
the job actually leaves `running`; queued retries and continuations use no slot.
Each active handler has separate cancellation flags, lease heartbeats and finalization.
The dashboard shows active jobs and configured slots for each current worker.

Managed generations read `WORKER_CONTROL_FILE` from a read-only bind-mounted
control directory. `standby` workers register and heartbeat but do not dispatch,
claim or maintain the queue; `active` admits work; `drain` permanently closes
admission for that process. Missing or invalid managed control fails closed to
standby. Unmanaged local workers without this setting retain the active default.
The control status acknowledgement is serialized with in-flight claims.
`worker --deployment-protocol` prints `1` without connecting to the database;
`worker --control-status` reads the local acknowledgement.

Deployment drain is independent of job cancellation and OS shutdown. A draining
worker keeps every job heartbeat, lets all admitted handlers and finalizations
finish naturally, then exits successfully. There is no drain deadline, task abort
or subprocess cancellation. A persisted drained generation cannot claim again
after restart. Candidate generations remain healthy in standby until admitted;
draining and active generations share the new generation’s configured global admission target.

- **Claim**: `UPDATE jobs SET status='running', locked_by=$id, locked_at=now(), heartbeat_at=now(), started_at=coalesce(started_at, now()), attempts=attempts+1, updated_at=now() WHERE id = (SELECT id FROM jobs WHERE status='queued' AND run_at<=now() ORDER BY run_at, created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`.
- **Wake-up**: `LISTEN jobs` (payload = job id) plus a 5 s poll fallback.
- **Live events**: after every progress/checkpoint update, every `job_logs` insert and every status change (claim, success, failure, retry back to queued, cancel, reaper requeue, shutdown pause) the worker runs `SELECT pg_notify('job_events', <job id as text>)`, ideally in the same transaction as the change (see "Live stream" below). Log lines that belong to a final status must be committed **before or together with** that terminal status update, otherwise the dashboard stream may already have sent `done`.
- **Heartbeat**: every 10 s for running jobs (`heartbeat_at`) and for the worker row (`workers.last_seen_at`).
- **Reaper**: running jobs whose `heartbeat_at` is older than 60 s go back to `queued` with `locked_by = null`; the checkpoint is kept so the job resumes. Log `warn` "worker lost, resuming from checkpoint".
- **Checkpoint**: handlers persist progress + checkpoint after every batch in a single UPDATE.
- **Cancel**: handlers check `cancel_requested` between batches; on cancel → `status='cancelled'`, `finished_at=now()`.
- **Explicit OS shutdown (SIGTERM/SIGINT)**: stop claiming, ask the handler to stop, save its checkpoint, set the job back to `queued` (`locked_by=null`), log "paused for shutdown", exit. Must finish well inside the container stop grace period (120 s). Deployment uses the independent drain protocol above, which allows the running job to finish instead.
- **Failure**: error → if `attempts < max_attempts`, `status='queued'`, `run_at = now() + 30s * 2^(attempts-1)`, checkpoint kept; else `status='failed'`, `finished_at=now()`. `error` holds the message; a log line is written.
- **Success**: `status='succeeded'`, `finished_at=now()`, `checkpoint=null`.
- **Scheduler**: every 30 s, lock due `recurring_jobs` (`enabled AND cron IS NOT NULL AND (next_run_at IS NULL OR next_run_at <= now())`, `FOR UPDATE SKIP LOCKED`) — rows with `cron IS NULL` are manual-only and must be ignored entirely (`cron` is nullable, so decode it as an optional value); if `next_run_at` is null just compute it; otherwise insert a job (respecting `concurrency_key`). If a different job holding the same `concurrency_key` is currently active, `scheduler.rs` defers the recurring job by leaving `next_run_at` pending instead of advancing it and skipping the day/slot; once enqueued, it sets `last_enqueued_at`, `last_job_id`, and the next `next_run_at`. Invalid cron → log and skip.
- **TV hand-off schedules** (catalog and cast): a cron occurrence that falls inside an active chain stays due. It starts one new chain after the last slice ends, and never a second chain beside it. If the chain is cancelled after the occurrence was due, the occurrence is skipped, so the scheduler does not restart a cancelled chain.
- **Long TV schedules** (popularity and search): a queued retry or running job of the same type/key consumes its due occurrence, so the scheduler advances to the next future cron without adding another run. A TV run that finishes while its old generation is draining also covers missed occurrences until the next cron boundary. Genuine later downtime still collapses into one catch-up run. The worker does not mutate or erase older job history during this handover.
- **Seeding**: none in the worker. Registered jobs are seeded by the DB migration (see `recurring_jobs`); the old built-in `search.reindex.daily` (cron `0 3 * * *`) is gone.
- **Extensibility**: a `JobHandler` trait + registry; adding a job type = one module implementing the trait + one registration line. Handlers get a context with `progress()`, `log()`, `checkpoint()`, `should_stop()` (shutdown or cancel).

### Search jobs (`search.reindex`, `search.sync`)

These generic jobs own only the seven Meilisearch indexes below. Movies are owned exclusively by `search.movies.sync`, documented in [movie search](movie-search.md). The index contract (uids, settings files, swap semantics, keys) is in [search-meilisearch.md](search-meilisearch.md).
Both: payload `{}` (no options; the old `drop` flag is removed), concurrency key **`search.index`** (shared → never run at the same time; the API answers `409` while one is queued/running). Both reproduce the API's document mappers exactly and apply the settings files in `apps/worker/src/jobs/search/meili/`, English-only indexes (`games_en`, `developers_en`, `publishers_en`, `genres_en`, `platforms_en`, `themes_en`, `posts_en`, primary key `id`), read source rows with keyset pagination (by primary key) in batches of 500 and add them with `POST /indexes/{uid}/documents`, waiting for each task; a rejected batch fails the whole task, is logged and fails the job.

**`search.reindex` — full reindex, zero downtime:**
1. For **each of the seven generic** indexes create `{uid}__build_{yyyymmddhhmmss}` (one shared timestamp per run) with its settings file.
2. Index **all** documents into the build indexes.
3. Only after **every generic** build is fully loaded, swap all seven with their stable uids in one `POST /swap-indexes` call (live search switches atomically, never to a half-filled index). A stable uid that does not exist yet is created by renaming the build into it.
4. Delete the build indexes, which now hold the old documents.
- Checkpoint: `{ suffix: "yyyymmddhhmmss", collectionIndex, lastId }` — resuming reuses the same build indexes (a build that vanished or has outdated settings is recreated and refilled); nothing is swapped until the import phase is complete. A run resumed after the swap only cleans up: the swap is found in Meilisearch's task history and never repeated. A fresh run (no checkpoint) first deletes stale `{uid}__build_*` indexes.
- Cancel deletes this run's half-built indexes and clears the checkpoint (a retry starts over); a failure keeps both so the retry resumes. Progress phases: `preparing`, `counting`, `indexing:<uid>`, `swapping indexes`, `cleanup`; `total` = sum of source row counts, known before indexing starts.

**`search.sync` — heal and fill missing documents (hourly, `17 * * * *`):**
- First, if any of the seven indexes is missing or its settings differ from the settings file, it logs the reason and runs the full reindex above instead (same checkpoint, so it resumes like `search.reindex`). This bootstraps the indexes after the Typesense cutover (migration `0044_schedule_search_sync` makes it due immediately) and rebuilds after a settings change.
- Otherwise, for each index, list the document ids in Meilisearch and the source ids in Postgres; add **only** the documents that exist in Postgres but are missing from the index. Existing documents are not touched; nothing is deleted.
- Progress: all indexes are diffed first (phase `diffing:<uid>`), so `total` = total missing count before indexing (phase `indexing:<uid>`). Logs per index: `N missing, M orphaned` and `N missing, M indexed`; orphans are only counted. Checkpoint `{ collectionIndex }` — resume skips finished indexes.

- Parity: shared golden fixtures (input rows → expected documents) are asserted by both a TS spec and a Rust test so mappers cannot drift.

### Game popularity (`catalog.popularity.refresh`, daily `52 6 * * *` UTC)

Payload `{}` only; concurrency key `search.index`, shared with both search jobs.
The Rust handler starts `/usr/local/bin/node` with the compiled existing
`/app/apps/api/dist/scripts/refresh-popularity.js`, without a shell or command
arguments from a job payload. Scoring stays in TypeScript. The image includes
Node 24, API/DB production dependencies and the compiled CLI; runtime settings
reuse `DATABASE_URL` and `MEILISEARCH_URL` / `MEILISEARCH_API_KEY` (the child
inherits the worker's environment and needs document write access), plus
`IGDB_CLIENT_ID` / `IGDB_CLIENT_SECRET`.
Missing configuration fails permanently with a controlled message.

The worker heartbeat continues while the child runs. Bounded, sanitized CLI
output updates the job log/progress; raw credentials and provider payloads are
not forwarded. There is no short task timeout: a roughly 308,000-game catalog
can take tens of minutes and over 1 GiB RSS for its initial full refresh.
Strict indexing failures fail the job and retries replay the refresh, including
indexing unchanged scores to repair a previously committed database update. No
provider-scan checkpoint is saved. Cancel, shutdown or lost lease kills and
reaps the child; abrupt task drop also requests child termination. A later
attempt safely starts over.

## API (`apps/api`, module `jobs`, all `preHandler: app.requireAdmin`)

| method | path | body / query | response |
|---|---|---|---|
| GET | `/api/jobs/dashboard` | `?status=&type=&recurringJobId=&page=&limit=` | `{ items: JobSummary[], total, page, limit }`; `status` is a job status or `processing` (= queued + running) |
| POST | `/api/jobs/dashboard` | `{ type, payload }` | `201 JobSummary`; `409` if an active job with the same concurrency key exists. If a registered job with that `type` exists, the run is linked to it (`recurringJobId`) |
| GET | `/api/jobs/dashboard/:id` | `?afterLogId=` | `{ job: JobSummary, logs: JobLog[] }` (logs after `afterLogId`, max 200, ascending) |
| POST | `/api/jobs/dashboard/:id/stream-token` | – | `201 { token, expiresAt, streamPath }` (`Cache-Control: no-store`); `400` invalid id, `404` unknown job |
| GET | `/api/jobs/dashboard/:id/stream` | `?afterLogId=&token=`, header `Last-Event-ID` | `text/event-stream` (see "Live stream"). Auth: Bearer admin **or** `?token=`; `400` invalid id, `401` (`err_stream_token_invalid` for a bad token), `404` unknown job — JSON, before streaming |
| OPTIONS | `/api/jobs/dashboard/:id/stream` | – | CORS preflight: `204`, `Access-Control-Allow-Methods: GET`, `Access-Control-Allow-Headers: Last-Event-ID` |
| POST | `/api/jobs/dashboard/:id/cancel` | – | `JobSummary` (queued → `cancelled` immediately; running → `cancelRequested=true`) |
| POST | `/api/jobs/dashboard/:id/retry` | – | `JobSummary` (failed/cancelled → `queued`, attempts reset, checkpoint kept = resume) |
| GET | `/api/jobs/dashboard/recurring` | – | `{ items: RegisteredJob[] }` |
| PUT | `/api/jobs/dashboard/recurring/:id` | `{ enabled?, cron?: string \| null }` | `RecurringJob` (`null` clears the cron = manual only; any cron change sets `next_run_at=null`) |
| POST | `/api/jobs/dashboard/recurring/:id/run` | – | `201 JobSummary` (linked via `recurringJobId`; `409` if the concurrency key is busy) |
| GET | `/api/jobs/dashboard/workers` | – | `{ items: Worker[] }` |

Enqueue = INSERT + `pg_notify('jobs', id)` + `pg_notify('job_events', id)` in one transaction; cancel and retry also notify `job_events` in their transaction. Job types are an allowlist (`apps/api/src/modules/jobs/job-types.ts`) with a static English description, a TypeBox payload schema and a concurrency key per type (`search.reindex` and `search.sync`: payload `{}`, key `search.index`).

```ts
JobSummary = { id, type, status, payload, progress: { phase?, processed?, total?, message? },
  cancelRequested, lockedBy: string | null, hasCheckpoint: boolean,
  attempts, maxAttempts, runAt, startedAt, finishedAt, error,
  recurringJobId, createdAt, updatedAt }            // timestamps ISO strings or null
JobLog = { id: number, level: "info" | "warn" | "error", message, createdAt }
RecurringJob = { id, type, cron: string | null, payload, enabled, nextRunAt, lastEnqueuedAt, lastJobId }
RegisteredJob = RecurringJob & { description: string | null,   // static per type; null if not allowlisted
  currentJob: JobSummary | null,   // newest queued/running run (by recurringJobId or type)
  lastJob: JobSummary | null }     // most recently finished (succeeded/failed/cancelled) run
Worker = { id, hostname, version, startedAt, lastSeenAt, online }
```

## Live stream (SSE)

`GET /api/jobs/dashboard/:id/stream`. The **browser connects directly to the API** (`https://api2.vefacaglar.com`):

1. The dashboard (with its normal admin session) calls `POST /api/jobs/dashboard/:id/stream-token` → `{ token, expiresAt, streamPath }` where `streamPath = /api/jobs/dashboard/<id>/stream`.
2. The browser opens `new EventSource(API_URL + streamPath + "?token=" + token)` (optionally `&afterLogId=`). On a `401` it fetches a new token and reconnects (EventSource's own reconnect reuses the old URL, so after 120 s a fresh token is needed for reconnects).

**Stream token**: HS256 JWT signed with `JOB_STREAM_TOKEN_SECRET` (unset = random per-process key, fine for one API instance); claims `sub` (user id), `jobId`, `scope: "job-stream"`, `iat`, `exp = iat + 120 s`. On connect the API verifies signature, expiry and scope, requires `jobId` = `:id`, and re-loads the user (must exist, be active and be admin); otherwise `401 { message }` (`err_stream_token_invalid`). The token is checked **only at connect time**; an open stream runs until its 30 min lifetime. Without `token` the route accepts the regular `Authorization: Bearer` admin session. Token values are redacted from request logs (`?token=[REDACTED]`); keep reverse-proxy access logs from recording query strings too.

**CORS (stream route only, no credentials)**: origins from `WEB_ORIGINS` (comma-separated; default `https://vefacaglar.com,https://www.vefacaglar.com`, plus `http://localhost:3000` outside production). For an allowed `Origin` the response carries `Access-Control-Allow-Origin: <origin>` and `Vary: Origin` — on the event stream and on JSON errors (400/401/404). Preflight `OPTIONS` → `204` with `GET` / `Last-Event-ID`. Other origins get no CORS headers (the browser blocks). Implemented as route-level options of the existing `@fastify/cors` plugin; all other routes keep the global `WEB_URL` origins.

Response headers: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no` (+ the usual CORS/helmet headers). The body starts with `retry: 3000`, then:

| event | id | data | when |
|---|---|---|---|
| `snapshot` | – | `JobSummary` | on connect, and whenever the job changed since the last snapshot (any field except `updatedAt`) |
| `log` | log id | `JobLog` | every log with `id > cursor`, ascending |
| `done` | – | `{ "status": "succeeded" \| "failed" \| "cancelled" }` | job is terminal and all logs were sent; the response then ends |
| `: ping` (comment) | – | – | every 15 s |

- **Cursor**: `job_logs.id` (`bigserial`, sent as the SSE `id`). `Last-Event-ID` (sent by EventSource on reconnect) overrides `?afterLogId`; a malformed header is ignored. Without any cursor the initial backlog is the **last 500** logs; with a cursor, all logs after it (paged by 500).
- **Change detection**: one process-wide `LISTEN job_events` connection in the API (`PgJobEventsListener`, postgres-js, same `DATABASE_URL`, opened on the first subscriber, closed 60 s after the last, reconnects with exponential backoff and then re-checks every stream). Each stream additionally re-checks every 2 s and coalesces bursts to at most one read per 250 ms.
- **Limits**: a stream ends after 30 min (no `done`; clients reconnect with `Last-Event-ID`). Slow clients are paused (DB is the buffer; the cursor only advances for written events) and disconnected if they do not drain within 30 s.
- **`job_events` channel contract**: `pg_notify('job_events', '<job uuid>')` — payload is only the job id as text; listeners re-read the row and logs, so extra/duplicate notifications are harmless and missed ones are covered by the 2 s re-check.
- Note: browsers' `EventSource` cannot send an `Authorization` header; clients use a fetch-based SSE reader (or a same-origin proxy) with the bearer token.

## Deployment

The worker runs as one active Docker container on the same VPS as the API, joined
to the database network. Managed generations use unique automatic worker IDs.
Deployments use immutable generation configurations: health-check the candidate
in standby, persistently drain previous generations without stopping their jobs,
then activate the candidate. Old generations may remain in the background until
their work finishes; the active generation applies its configurable admission target.
Rollback uses a fresh standby generation through the same protocol. Retired
containers have restart disabled before drain and are cleaned up only after exit.
Legacy images without the control protocol require a separate verified idle
handoff; they must never be started as supposedly standby candidates.
Image: `ghcr.io/<repo>-worker`, built and deployed by
`.github/workflows/ci-deploy.yml`. Env: `DATABASE_URL`, `MEILISEARCH_URL`,
`MEILISEARCH_API_KEY`, optional `WORKER_ID` for independently managed workers,
`RUST_LOG`. Logs are JSON lines on stdout ([application logs](application-logs.md)).

Local: `pnpm --filter worker worker:dev` (deliberately not part of `pnpm dev`). Check the configured database and service URLs first; the worker can run jobs against them.

## Game catalog collection

`catalog.games.import` replaces the former GitHub Actions collector. Its registered cron is `0 */6 * * *` UTC, payload `{}`, and concurrency key `catalog.games.import`. Each run invokes the existing canonical importer for up to 330 minutes. It scans ascending raw IGDB IDs, keeps curated fields, imports eligible remakes, publishes the existing incremental search events, and resumes from `catalog_import_state.id = 'igdb'`. A page and its raw cursor commit together through `DbProvider`; even a page with no eligible games advances. A failed page rolls back both. An overlapping process with an outdated cursor fails before writes.

The worker uses the same IGDB and Meilisearch environment as popularity refresh. Collection limits itself to one provider request per second and uses bounded exponential backoff on IGDB 429 responses (including Retry-After). The independent concurrency key permits search and popularity jobs to continue; provider-wide throttling can still delay concurrent runs. Cancellation kills and reaps the Node child while its independent worker heartbeat stays active. The next attempt resumes the last committed page.

Migration `0047_free_dorian_gray` creates zero progress and a disabled six-hour registration. For existing production, restore the old Actions checkpoint and seed it once while the registration is disabled and no importer run exists, then enable it in Registered jobs. Fresh installations can enable immediately to scan idempotently from zero. Never infer progress from `MAX(games.igdb_id)` because targeted popularity discovery may have inserted higher IDs. The temporary manual-only checkpoint bridge is removed after the production transfer.

The same migration changes the old five-minute `search.movies.sync` default to `50 7 * * *` UTC. Source changes persist dirty revisions without moving this schedule. One daily/manual campaign may have bounded continuation jobs until its index is complete.

## Existing game scores

`catalog.games.scores.refresh` runs daily at `30 4 * * *` UTC with payload `{}` and supports Run now. Discovery scans new raw IDs, so this independent job revisits existing IGDB-linked games in batches of 500. Each run freezes its upper IGDB ID and saves a `jobs.checkpoint` cursor after both its database batch and strict bulk search publication succeed. Interrupted runs resume the same job ID. Failed search writes replay the batch before advancing. It shares `search.index` with reindex and popularity publication, and uses one IGDB request per second.

Only IGDB-owned critic score, critic count and total rating count are refreshed. Metacritic and OpenCritic values stay under their existing provenance. The score/count pair is updated together, including explicit removal by a returned provider row. An omitted game preserves its prior scores. Malformed or conflicting provider batches fail without publication. Only changed score rows are written. Critic changes set nullable `games.igdb_scores_index_token` to mark strict search publication pending in the same transaction. Total rating count changes alone need no search write because that count is absent from the search document. Unchanged and omitted rows are skipped unless a prior publication is pending. Successful search writes clear only the exact pending token, so retries and cancellation preserve unsynchronized changes across runs. New games discovered beyond the frozen upper bound join the next daily pass. Migration `0060_yellow_pet_avengers` adds that nullable pending token and enables the independent daily registration for existing installations.

## Game completion times

`catalog.games.completion_times.refresh` runs daily at `10 4 * * *` UTC and supports Run now with payload `{}`. Its independent concurrency key is `catalog.games.completion_times`. The existing worker Node runtime uses the configured IGDB credentials and fetches the complete official `game_time_to_beats` endpoint in raw-ID pages of 500. The current provider feed contains about 9,700 records, so one bounded run collects and atomically publishes the complete snapshot into `game_igdb_completion_times`.

The job checks the provider count before and after the pass, verifies every page advances and game identities are unique, and retries a changing count once. A blocked, partial, empty or invalid feed fails without replacing published values. Source edits update existing rows, and rows removed by the provider are deleted only after a verified complete pass. No search rebuild is required because public search cards rehydrate these fields from PostgreSQL. Job logs report provider records, records with a displayable category, matched catalog games and usable matched games.

The table stores provider-specific raw seconds, submission counts and source update dates. IGDB's `hastily` means average time to credits, `normally` includes some extras, and `completely` means 100% completion. These values and their provenance are separate from legacy HLTB fields and personal play logs. The public display policy accepts positive integer durations up to 1,000 hours per category, requires at least one submission, and suppresses both categories involved in an inverted ordering. It retains unaffected categories. This cutoff is a site sanity policy, not an IGDB accuracy guarantee. Low sample counts remain visible and are explicitly labeled on game details. Games without a usable provider measurement show unavailable coverage instead of an inferred duration.

Official field definitions are documented in [IGDB Game Time To Beat](https://api-docs.igdb.com/#game-time-to-beat).

## Independent completion reports

The same `catalog.games.completion_times.refresh` job also refreshes separately attributed Backloggd, IFDB and VNDB observations. Its outer deadline is ten minutes, with an eight-minute independent-source budget. Plain progress lines report each provider's attempted, accepted and newly added observations. Existing observations retain their original fetch date across provider outages.

| Provider | Stored measurement | Identity proof | Access and attribution |
| --- | --- | --- | --- |
| Backloggd | Public `to finish` and `to master` values, across editions | Current canonical IGDB numeric ID and exact game-page IGDB backlink | Identified product client, public top-level game pages, current robots policy, two seconds between requests. Store numeric observations and their source URL. |
| IFDB | Median minutes to one final ending, without hints or a walkthrough | Wikidata P5794 canonical IGDB slug verified through IGDB, linked P6748 TUID, exact TUID API response | Official JSON search API with `tuid:… playtime:0-60000`, one request per second. Submission count remains unknown. |
| VNDB | Average user-submitted play time and play-time vote count | Verified canonical IGDB/Wikidata identity, P3180 ID, exact Kana response ID and compatible explicit cross-links | Official keyless Kana API in batches of up to 100 entries, one request per second. This remains a separate play-time measurement. |

Backloggd considers the current top 512 games and checks at most 128 due titles per run, paced at one request every two seconds. Up to 32 overdue published measurements receive priority, and the remaining capacity rotates through the oldest checks, including discovery. This prevents unchecked titles from delaying refreshes of popular published measurements while preserving progress through the wider cohort. Accepted observations are due again after three days, unavailable results after seven days. Provider cooldowns and the shared eight-minute budget still apply, and older accepted observations retain their actual fetch date.

Identity discovery is cached for seven days. Ambiguous external IDs, edition collisions and conflicting Wikidata owners are excluded. A failed identity refresh retains the previous verified map. Public source observations live in `game_completion_reports`, independently of IGDB snapshots and personal logs. A demonstrably wrong identity invalidates that observation. An unavailable or empty source response only advances its check cache and preserves previously accepted values.

Missing or mismatched Backloggd pages are checked again after thirty days. Every checked candidate advances, including unsupported canonical editions. Completed checks commit in small cohorts, so an interrupted run resumes beyond its last committed cohort. A changed verified provider ID bypasses the previous ID’s cache. A forbidden robots path, access denial or challenge stops that provider. IFDB and VNDB have separate seven-day per-game caches and provider cooldowns. Every accepted record includes its exact source URL, scope, statistic and fetch date. Missing provider update dates and sample counts stay nullable.

The API computes finish and mastery summaries from the applicable source reports. Each provider contributes one estimate per metric. Two estimates agree when their difference is at most the larger of one minute or twenty percent of the smaller estimate. A unique, pairwise-compatible strict majority is averaged, with excluded providers retained in the response and original values visible in game details. Tied camps, overlapping non-transitive clusters and missing majorities produce a qualified range. Average play-time measurements remain in their own source category. Typed search, ordinary browsing and details hydrate these fields directly from PostgreSQL.

Provider references are [Backloggd Terms](https://backloggd.com/about/terms-of-service/), [Backloggd robots policy](https://backloggd.com/robots.txt), [IFDB JSON search](https://ifdb.org/api/search), [IFDB median finish definition](https://ifdb.org/news?item=150), and [VNDB Kana fields and usage](https://api.vndb.org/kana).

## TV series jobs

The independent `catalog.tv-series.sync`, `catalog.tv-series.popularity.refresh`, and `search.tv-series.sync` registrations import normalized TVmaze shows/seasons/episodes, publish verified daily popularity, and maintain the dedicated TV index. Their enabled UTC schedules, initial run order, source licensing, batching and recovery behavior are documented in [TV series catalog](tv-series.md). They share no concurrency key or index with game/movie jobs.

`catalog.tv-series.cast.refresh` additionally enriches official show-level main cast, reuses verified shared movie people, and preserves UUID aliases when a later identity proof merges a TV-only person. It has an independent concurrency key and hands remaining work to a successor job, sharing the TVmaze provider gate with catalog sync. See [TV cast identity and rollout notes](tv-series.md#main-cast-and-shared-actor-profiles).
