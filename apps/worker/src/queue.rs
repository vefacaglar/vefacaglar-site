//! All SQL against the job tables. Runtime queries only (no `query!` macros),
//! so building the worker never needs a database.
//!
//! Every write the dashboard cares about (status change, progress/checkpoint,
//! job_logs insert) emits `pg_notify('job_events', <job id>)` in the same
//! statement or transaction, so listeners only hear about committed changes.

use std::time::Duration;

use serde_json::Value;
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

use crate::context::Progress;
use crate::jobs::catalog::tv_series::JOB_TYPES as TV_JOB_TYPES;

/// Seconds without a heartbeat after which a running job is considered lost.
pub const STALE_AFTER_SECS: i64 = 60;

/// Transaction lock reserved for admitting jobs into the running state.
const CLAIM_LOCK_KEY: i64 = 0x6a6f_6263_6c61_696d;

/// Channel for live dashboard updates; payload = job id.
pub const JOB_EVENTS_CHANNEL: &str = "job_events";
/// Channel the API notifies on enqueue; payload = job id.
pub const JOBS_CHANNEL: &str = "jobs";

/// Appended to `FROM <cte> c` so the statement notifies once per affected row.
const NOTIFY_LATERAL: &str = ", LATERAL (SELECT pg_notify('job_events', c.id::text)) AS n";

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct ClaimedJob {
    pub id: Uuid,
    #[sqlx(rename = "type")]
    pub job_type: String,
    pub payload: Value,
    pub checkpoint: Option<Value>,
    pub attempts: i32,
    pub max_attempts: i32,
    pub cancel_requested: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogLevel {
    Info,
    Warn,
    Error,
}

impl LogLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Info => "info",
            Self::Warn => "warn",
            Self::Error => "error",
        }
    }
}

/// Claims the next due job of a handled type (spec "Claim" query, restricted
/// to `types` so jobs of unknown types stay visible as queued).
pub async fn claim(
    pool: &PgPool,
    worker_id: &str,
    types: &[String],
    concurrency: usize,
) -> sqlx::Result<Option<ClaimedJob>> {
    let mut tx = pool.begin().await?;
    // A waiting claim needs a fresh snapshot after the preceding claim commits,
    // even when the connection's default isolation level is repeatable read.
    sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
        .execute(&mut *tx)
        .await?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(CLAIM_LOCK_KEY)
        .execute(&mut *tx)
        .await?;
    let running: i64 = sqlx::query_scalar("SELECT count(*) FROM jobs WHERE status = 'running'")
        .fetch_one(&mut *tx)
        .await?;
    if running >= concurrency as i64 {
        tx.commit().await?;
        return Ok(None);
    }

    let claimed = sqlx::query_as::<_, ClaimedJob>(&format!(
        "WITH c AS ( \
             UPDATE jobs SET status = 'running', locked_by = $1, locked_at = now(), heartbeat_at = now(), \
                 started_at = coalesce(started_at, now()), attempts = attempts + 1, updated_at = now() \
             WHERE id = ( \
                 SELECT id FROM jobs \
                 WHERE status = 'queued' AND run_at <= now() AND type = ANY($2) \
                 ORDER BY run_at, created_at \
                 FOR UPDATE SKIP LOCKED \
                 LIMIT 1 \
             ) \
             RETURNING id, type, payload, checkpoint, attempts, max_attempts, cancel_requested \
         ) \
         SELECT c.id, c.type, c.payload, c.checkpoint, c.attempts, c.max_attempts, c.cancel_requested \
         FROM c{NOTIFY_LATERAL}"
    ))
    .bind(worker_id)
    .bind(types)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(claimed)
}

/// Inserts one job_logs row and notifies, in one statement.
pub async fn insert_log(
    pool: &PgPool,
    job_id: Uuid,
    level: LogLevel,
    message: &str,
) -> sqlx::Result<()> {
    insert_logs(pool, job_id, &[(level, message)]).await
}

/// Inserts several job_logs rows with a single notify.
pub async fn insert_logs(
    pool: &PgPool,
    job_id: Uuid,
    lines: &[(LogLevel, &str)],
) -> sqlx::Result<()> {
    if lines.is_empty() {
        return Ok(());
    }
    let levels: Vec<&str> = lines.iter().map(|(l, _)| l.as_str()).collect();
    let messages: Vec<&str> = lines.iter().map(|(_, m)| *m).collect();
    sqlx::query(
        "WITH i AS ( \
             INSERT INTO job_logs (job_id, level, message) \
             SELECT $1, l.level, l.message FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS l(level, message, ord) \
             ORDER BY l.ord \
             RETURNING job_id \
         ) \
         SELECT pg_notify('job_events', $1::text) WHERE EXISTS (SELECT 1 FROM i)",
    )
    .bind(job_id)
    .bind(&levels)
    .bind(&messages)
    .execute(pool)
    .await?;
    Ok(())
}

async fn insert_log_tx(
    tx: &mut Transaction<'_, Postgres>,
    job_id: Uuid,
    level: LogLevel,
    message: &str,
) -> sqlx::Result<()> {
    sqlx::query("INSERT INTO job_logs (job_id, level, message) VALUES ($1, $2, $3)")
        .bind(job_id)
        .bind(level.as_str())
        .bind(message)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn notify_tx(
    tx: &mut Transaction<'_, Postgres>,
    channel: &str,
    job_id: Uuid,
) -> sqlx::Result<()> {
    sqlx::query("SELECT pg_notify($1, $2)")
        .bind(channel)
        .bind(job_id.to_string())
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Result of a guarded update on a job this worker holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Held {
    /// Still ours; carries the current `cancel_requested` flag.
    Yes { cancel_requested: bool },
    /// The job was reaped or otherwise taken away from this worker.
    Lost,
}

fn held(row: Option<(bool,)>) -> Held {
    match row {
        Some((cancel_requested,)) => Held::Yes { cancel_requested },
        None => Held::Lost,
    }
}

const HELD_BY_ME: &str = "id = $1 AND locked_by = $2 AND status = 'running'";

/// Heartbeats are frequent and carry no user-visible change: no notify.
pub async fn heartbeat_job(pool: &PgPool, job_id: Uuid, worker_id: &str) -> sqlx::Result<Held> {
    let row: Option<(bool,)> = sqlx::query_as(&format!(
        "UPDATE jobs SET heartbeat_at = now() WHERE {HELD_BY_ME} RETURNING cancel_requested"
    ))
    .bind(job_id)
    .bind(worker_id)
    .fetch_optional(pool)
    .await?;
    Ok(held(row))
}

pub async fn save_progress(
    pool: &PgPool,
    job_id: Uuid,
    worker_id: &str,
    progress: &Progress,
) -> sqlx::Result<Held> {
    let row: Option<(bool,)> = sqlx::query_as(&format!(
        "WITH c AS ( \
             UPDATE jobs SET progress = $3, heartbeat_at = now(), updated_at = now() \
             WHERE {HELD_BY_ME} RETURNING id, cancel_requested \
         ) \
         SELECT c.cancel_requested FROM c{NOTIFY_LATERAL}"
    ))
    .bind(job_id)
    .bind(worker_id)
    .bind(sqlx::types::Json(progress))
    .fetch_optional(pool)
    .await?;
    Ok(held(row))
}

/// Persists progress and checkpoint in a single UPDATE (spec "Checkpoint").
pub async fn save_checkpoint(
    pool: &PgPool,
    job_id: Uuid,
    worker_id: &str,
    progress: &Progress,
    checkpoint: &Value,
) -> sqlx::Result<Held> {
    let row: Option<(bool,)> = sqlx::query_as(&format!(
        "WITH c AS ( \
             UPDATE jobs SET progress = $3, checkpoint = $4, heartbeat_at = now(), updated_at = now() \
             WHERE {HELD_BY_ME} RETURNING id, cancel_requested \
         ) \
         SELECT c.cancel_requested FROM c{NOTIFY_LATERAL}"
    ))
    .bind(job_id)
    .bind(worker_id)
    .bind(sqlx::types::Json(progress))
    .bind(checkpoint)
    .fetch_optional(pool)
    .await?;
    Ok(held(row))
}

/// Runs a guarded status UPDATE plus an optional log line in one transaction
/// and notifies once. Returns whether the job was still held by this worker.
async fn transition(
    pool: &PgPool,
    job_id: Uuid,
    worker_id: &str,
    set_clause: &str,
    log: Option<(LogLevel, &str)>,
) -> sqlx::Result<bool> {
    let mut tx = pool.begin().await?;
    let done = sqlx::query(&format!(
        "UPDATE jobs SET {set_clause}, updated_at = now() WHERE {HELD_BY_ME}"
    ))
    .bind(job_id)
    .bind(worker_id)
    .execute(&mut *tx)
    .await?;
    if done.rows_affected() != 1 {
        tx.rollback().await?;
        return Ok(false);
    }
    if let Some((level, message)) = log {
        insert_log_tx(&mut tx, job_id, level, message).await?;
    }
    notify_tx(&mut tx, JOB_EVENTS_CHANNEL, job_id).await?;
    tx.commit().await?;
    Ok(true)
}

pub async fn mark_succeeded(
    pool: &PgPool,
    job_id: Uuid,
    worker_id: &str,
    log: &str,
) -> sqlx::Result<bool> {
    let mut tx = pool.begin().await?;
    // Read cancellation during finalization, including after the child exits.
    let status: Option<(String, String)> = sqlx::query_as(&format!(
        "UPDATE jobs SET status = CASE WHEN (type = 'catalog.movies.sync' OR type = ANY($3)) AND cancel_requested THEN 'cancelled' ELSE 'succeeded' END, \
         finished_at = now(), checkpoint = NULL, error = NULL, cancel_requested = false, updated_at = now() \
         WHERE {HELD_BY_ME} RETURNING status, type"
    ))
    .bind(job_id).bind(worker_id).bind(TV_JOB_TYPES.as_slice()).fetch_optional(&mut *tx).await?;
    let Some((status, job_type)) = status else {
        tx.rollback().await?;
        return Ok(false);
    };
    insert_log_tx(
        &mut tx,
        job_id,
        if status == "cancelled" {
            LogLevel::Warn
        } else {
            LogLevel::Info
        },
        if status == "cancelled" {
            if job_type == "catalog.movies.sync" {
                "cancelled before movie sync finalization"
            } else {
                "cancelled before TV job finalization"
            }
        } else {
            log
        },
    )
    .await?;
    notify_tx(&mut tx, JOB_EVENTS_CHANNEL, job_id).await?;
    tx.commit().await?;
    Ok(true)
}

#[derive(sqlx::FromRow)]
struct ContinuationRow {
    job_type: String,
    payload: Value,
    concurrency_key: Option<String>,
    recurring_job_id: Option<String>,
    attempts: i32,
    max_attempts: i32,
    created_by: Option<Uuid>,
    cancel_requested: bool,
}

/// Allowlist: movie title/search batches and TV catalog/cast slices. Newly
/// designed jobs stay excluded.
/// The held row is terminal and its successor exists in the same commit;
/// retrying finalization cannot enqueue a second one.
pub async fn mark_succeeded_with_continuation(
    pool: &PgPool,
    job_id: Uuid,
    worker_id: &str,
    log: &str,
    run_at: chrono::DateTime<chrono::Utc>,
) -> sqlx::Result<bool> {
    finish_with_successor(pool, job_id, worker_id, log, run_at, false).await
}

/// Same hand-off for a batch that did no work: its successor starts with the
/// failed attempts of this job instead of a fresh retry budget.
pub async fn mark_deferred(
    pool: &PgPool,
    job_id: Uuid,
    worker_id: &str,
    log: &str,
    run_at: chrono::DateTime<chrono::Utc>,
) -> sqlx::Result<bool> {
    finish_with_successor(pool, job_id, worker_id, log, run_at, true).await
}

async fn finish_with_successor(
    pool: &PgPool,
    job_id: Uuid,
    worker_id: &str,
    log: &str,
    run_at: chrono::DateTime<chrono::Utc>,
    keep_failed_attempts: bool,
) -> sqlx::Result<bool> {
    let mut tx = pool.begin().await?;
    // Read cancellation in the UPDATE itself, rather than relying on the worker's
    // last heartbeat: a cancel request may race the subprocess exit.
    let row: Option<ContinuationRow> = sqlx::query_as(&format!(
        "UPDATE jobs SET status = CASE WHEN cancel_requested THEN 'cancelled' ELSE 'succeeded' END, \
         finished_at = now(), checkpoint = NULL, error = NULL, updated_at = now() \
         WHERE {HELD_BY_ME} AND ((type = 'catalog.movies.english_titles' AND concurrency_key = 'catalog.movies.english_titles') OR (type = 'search.movies.sync' AND concurrency_key IN ('search.index', 'search.movies.index')) OR (type = 'catalog.tv-series.cast.refresh' AND concurrency_key = 'catalog.tv-series.cast') OR (type = 'catalog.tv-series.sync' AND concurrency_key = 'catalog.tv-series')) \
         RETURNING type AS job_type, payload, concurrency_key, recurring_job_id, attempts, max_attempts, created_by, cancel_requested"
    ))
    .bind(job_id).bind(worker_id).fetch_optional(&mut *tx).await?;
    let Some(ContinuationRow {
        job_type,
        payload,
        concurrency_key: key,
        recurring_job_id: recurring_id,
        attempts,
        max_attempts,
        created_by,
        cancel_requested: cancelled,
    }) = row
    else {
        tx.rollback().await?;
        return Ok(false);
    };
    insert_log_tx(
        &mut tx,
        job_id,
        if cancelled {
            LogLevel::Warn
        } else {
            LogLevel::Info
        },
        if cancelled {
            "cancelled before the next bounded batch was enqueued"
        } else {
            log
        },
    )
    .await?;
    notify_tx(&mut tx, JOB_EVENTS_CHANNEL, job_id).await?;
    if !cancelled
        && let Some(next_id) = enqueue_in_tx(
            &mut tx,
            &job_type,
            &payload,
            if job_type == "search.movies.sync" {
                Some("search.movies.index")
            } else {
                key.as_deref()
            },
            recurring_id.as_deref(),
        )
        .await?
    {
        // The current attempt did not fail, so only the earlier ones carry over.
        let failed_attempts = if keep_failed_attempts {
            (attempts - 1).max(0)
        } else {
            0
        };
        sqlx::query("UPDATE jobs SET run_at = GREATEST($2, now() + interval '30 seconds'), max_attempts = $3, created_by = $4, attempts = $5 WHERE id = $1")
                .bind(next_id).bind(run_at).bind(max_attempts).bind(created_by).bind(failed_attempts).execute(&mut *tx).await?;
        insert_log_tx(
            &mut tx,
            job_id,
            LogLevel::Info,
            &format!("next bounded batch: {next_id}"),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(true)
}

pub async fn mark_cancelled(
    pool: &PgPool,
    job_id: Uuid,
    worker_id: &str,
    log: &str,
) -> sqlx::Result<bool> {
    transition(
        pool,
        job_id,
        worker_id,
        "status = 'cancelled', finished_at = now()",
        Some((LogLevel::Warn, log)),
    )
    .await
}

/// Graceful shutdown: back to `queued` with the checkpoint kept. The attempt
/// counter is rolled back because a deploy is not a failure.
pub async fn requeue_for_shutdown(
    pool: &PgPool,
    job_id: Uuid,
    worker_id: &str,
    level: LogLevel,
    log: &str,
) -> sqlx::Result<bool> {
    transition(
        pool,
        job_id,
        worker_id,
        "status = 'queued', locked_by = NULL, locked_at = NULL, attempts = GREATEST(attempts - 1, 0)",
        Some((level, log)),
    )
    .await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureResult {
    Retrying,
    Cancelled,
    Failed,
    Lost,
}

/// Records a failed attempt: re-queued with backoff while attempts remain
/// (checkpoint kept), otherwise `failed`. Writes the matching log line and
/// notifies in the same transaction.
pub async fn mark_failed(
    pool: &PgPool,
    job_id: Uuid,
    worker_id: &str,
    error: &str,
    retry_in: Duration,
    permanent: bool,
) -> sqlx::Result<FailureResult> {
    let mut tx = pool.begin().await?;
    let row: Option<(String,)> = sqlx::query_as(&format!(
        "UPDATE jobs SET \
             status = CASE WHEN cancel_requested AND type = ANY($6) THEN 'cancelled' WHEN NOT $5 AND attempts < max_attempts THEN 'queued' ELSE 'failed' END, \
             run_at = CASE WHEN cancel_requested AND type = ANY($6) THEN run_at WHEN NOT $5 AND attempts < max_attempts THEN now() + make_interval(secs => $4) ELSE run_at END, \
             finished_at = CASE WHEN cancel_requested AND type = ANY($6) THEN now() WHEN NOT $5 AND attempts < max_attempts THEN NULL ELSE now() END, \
             locked_by = CASE WHEN NOT $5 AND attempts < max_attempts THEN NULL ELSE locked_by END, \
             locked_at = CASE WHEN NOT $5 AND attempts < max_attempts THEN NULL ELSE locked_at END, \
             error = CASE WHEN cancel_requested AND type = ANY($6) THEN NULL ELSE $3 END, updated_at = now() \
         WHERE {HELD_BY_ME} RETURNING status"
    ))
    .bind(job_id)
    .bind(worker_id)
    .bind(error)
    .bind(retry_in.as_secs_f64())
    .bind(permanent)
    .bind(TV_JOB_TYPES.as_slice())
    .fetch_optional(&mut *tx)
    .await?;
    let result = match row.as_ref().map(|r| r.0.as_str()) {
        Some("queued") => FailureResult::Retrying,
        Some("cancelled") => FailureResult::Cancelled,
        Some(_) => FailureResult::Failed,
        None => {
            tx.rollback().await?;
            return Ok(FailureResult::Lost);
        }
    };
    let message = match result {
        FailureResult::Cancelled => "cancelled while the TV child stopped".to_string(),
        FailureResult::Retrying => format!("failed: {error}; retrying in {}s", retry_in.as_secs()),
        _ if permanent => format!("failed permanently: {error}"),
        _ => format!("failed: {error}"),
    };
    insert_log_tx(
        &mut tx,
        job_id,
        if result == FailureResult::Cancelled {
            LogLevel::Warn
        } else {
            LogLevel::Error
        },
        &message,
    )
    .await?;
    notify_tx(&mut tx, JOB_EVENTS_CHANNEL, job_id).await?;
    tx.commit().await?;
    Ok(result)
}

/// Re-queues running jobs whose worker stopped heartbeating (checkpoint kept,
/// so they resume). Jobs that already used every attempt are failed instead,
/// so a job that crashes its worker cannot loop forever. Returns reaped ids.
pub async fn reap_stale(pool: &PgPool) -> sqlx::Result<Vec<Uuid>> {
    let rows: Vec<(Uuid,)> = sqlx::query_as(&format!(
        "WITH c AS ( \
             UPDATE jobs SET \
                 status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END, \
                 finished_at = CASE WHEN attempts < max_attempts THEN NULL ELSE now() END, \
                 error = CASE WHEN attempts < max_attempts THEN error ELSE 'worker lost and no attempts left' END, \
                 locked_by = NULL, locked_at = NULL, updated_at = now() \
             WHERE status = 'running' \
               AND (heartbeat_at IS NULL OR heartbeat_at < now() - make_interval(secs => $1)) \
             RETURNING id, status \
         ), logs AS ( \
             INSERT INTO job_logs (job_id, level, message) \
             SELECT id, \
                    CASE WHEN status = 'queued' THEN 'warn' ELSE 'error' END, \
                    CASE WHEN status = 'queued' THEN 'worker lost, resuming from checkpoint' \
                         ELSE 'worker lost and no attempts left; marked failed' END \
             FROM c \
         ) \
         SELECT c.id FROM c{NOTIFY_LATERAL}"
    ))
    .bind(STALE_AFTER_SECS as f64)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

pub async fn upsert_worker(
    pool: &PgPool,
    worker_id: &str,
    hostname: &str,
    version: &str,
    started_at: chrono::DateTime<chrono::Utc>,
    concurrency: usize,
    active_jobs: usize,
) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO workers (id, hostname, version, started_at, last_seen_at, concurrency, active_jobs) \
         VALUES ($1, $2, $3, $4, now(), $5, $6) \
         ON CONFLICT (id) DO UPDATE SET hostname = EXCLUDED.hostname, version = EXCLUDED.version, \
             started_at = EXCLUDED.started_at, last_seen_at = now(), concurrency = EXCLUDED.concurrency, active_jobs = EXCLUDED.active_jobs",
    )
    .bind(worker_id)
    .bind(hostname)
    .bind(version)
    .bind(started_at)
    .bind(concurrency as i32)
    .bind(active_jobs as i32)
    .execute(pool)
    .await?;
    Ok(())
}

/// Drops worker rows offline for an hour, retaining any current job lease.
/// Job history stores worker ids independently and is preserved.
pub async fn prune_workers(pool: &PgPool) -> sqlx::Result<u64> {
    let done = sqlx::query(
        "DELETE FROM workers w WHERE last_seen_at < now() - interval '1 hour' \
         AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.status = 'running' AND j.locked_by = w.id)",
    )
    .execute(pool)
    .await?;
    Ok(done.rows_affected())
}

/// Minimal identity of an active (`queued` or `running`) job holding a
/// `concurrency_key`, used by the scheduler to classify enqueue conflicts.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct ActiveConcurrencyHolder {
    #[sqlx(rename = "type")]
    pub job_type: String,
    pub recurring_job_id: Option<String>,
}

/// Returns the active (`queued` or `running`) job holding `concurrency_key`, if any.
pub async fn active_concurrency_holder_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    concurrency_key: &str,
) -> sqlx::Result<Option<ActiveConcurrencyHolder>> {
    sqlx::query_as(
        "SELECT type, recurring_job_id FROM jobs \
         WHERE (concurrency_key = $1 OR ($1 = 'search.movies.index' AND type = 'search.movies.sync')) AND status IN ('queued', 'running') \
         LIMIT 1",
    )
    .bind(concurrency_key)
    .fetch_optional(&mut **tx)
    .await
}

/// Inserts a job unless an active job holds the same concurrency key (the
/// partial unique index turns that into a no-op). Notifies `jobs` (workers)
/// and `job_events` (dashboard) on commit.
pub async fn enqueue_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    job_type: &str,
    payload: &Value,
    concurrency_key: Option<&str>,
    recurring_job_id: Option<&str>,
) -> sqlx::Result<Option<Uuid>> {
    let row: Option<(Uuid,)> = sqlx::query_as(
        "INSERT INTO jobs (type, payload, concurrency_key, recurring_job_id) \
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id",
    )
    .bind(job_type)
    .bind(payload)
    .bind(concurrency_key)
    .bind(recurring_job_id)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some((id,)) = row {
        let message = match recurring_job_id {
            Some(r) => format!("enqueued by recurring job {r}"),
            None => "enqueued".to_string(),
        };
        insert_log_tx(tx, id, LogLevel::Info, &message).await?;
        notify_tx(tx, JOBS_CHANNEL, id).await?;
        notify_tx(tx, JOB_EVENTS_CHANNEL, id).await?;
    }
    Ok(row.map(|r| r.0))
}
