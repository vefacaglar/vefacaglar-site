//! Queue SQL against a real Postgres with the Drizzle migrations applied.
//! Skipped unless `WORKER_TEST_DATABASE_URL` is set. NEVER point it at
//! production: the test inserts and deletes rows in `jobs`.

use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sqlx::postgres::PgListener;
use sqlx::{PgPool, postgres::PgPoolOptions};
use uuid::Uuid;
use worker::context::{JobContext, Progress};
use worker::handler::{JobHandler, JobOutcome, Registry};
use worker::queue::{self, FailureResult, Held};
use worker::scheduler;

// Queue admission and stale recovery are global, so fixtures sharing this
// disposable database must not manufacture competing running rows in parallel.
static QUEUE_FIXTURE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn pool() -> Option<PgPool> {
    let url = std::env::var("WORKER_TEST_DATABASE_URL").ok()?;
    Some(
        PgPool::connect(&url)
            .await
            .expect("connect WORKER_TEST_DATABASE_URL"),
    )
}

#[tokio::test]
async fn claim_checkpoint_fail_reap_cycle() {
    let _fixture = QUEUE_FIXTURE.lock().await;
    let Some(pool) = pool().await else {
        eprintln!("WORKER_TEST_DATABASE_URL not set; skipping");
        return;
    };
    let job_type = format!("test.{}", Uuid::new_v4());
    let worker_id = format!("test-worker-{}", Uuid::new_v4());
    let types = vec![job_type.clone()];
    let job_id: Uuid =
        sqlx::query_scalar("INSERT INTO jobs (type, payload) VALUES ($1, '{}') RETURNING id")
            .bind(&job_type)
            .fetch_one(&pool)
            .await
            .unwrap();

    let mut listener = PgListener::connect_with(&pool).await.unwrap();
    listener.listen("job_events").await.unwrap();

    let claimed = queue::claim(&pool, &worker_id, &types, 2)
        .await
        .unwrap()
        .expect("claimed");
    assert_eq!(claimed.id, job_id);
    assert_eq!(claimed.attempts, 1);
    let event = tokio::time::timeout(Duration::from_secs(5), listener.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.payload(), job_id.to_string());
    assert!(
        queue::claim(&pool, &worker_id, &types, 2)
            .await
            .unwrap()
            .is_none()
    );

    let progress = Progress {
        phase: Some("indexing:test".into()),
        processed: Some(1),
        total: Some(2),
        message: None,
    };
    let held = queue::save_checkpoint(&pool, job_id, &worker_id, &progress, &json!({"n": 1}))
        .await
        .unwrap();
    assert_eq!(
        held,
        Held::Yes {
            cancel_requested: false
        }
    );
    assert_eq!(
        queue::save_progress(&pool, job_id, "someone-else", &progress)
            .await
            .unwrap(),
        Held::Lost
    );

    let result = queue::mark_failed(
        &pool,
        job_id,
        &worker_id,
        "boom",
        Duration::from_secs(30),
        false,
    )
    .await
    .unwrap();
    assert_eq!(result, FailureResult::Retrying);
    let (status, checkpoint): (String, Option<serde_json::Value>) =
        sqlx::query_as("SELECT status, checkpoint FROM jobs WHERE id = $1")
            .bind(job_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(status, "queued");
    assert_eq!(checkpoint, Some(json!({"n": 1})));

    // Simulate a lost worker and reap it.
    sqlx::query("UPDATE jobs SET status = 'running', locked_by = 'ghost', heartbeat_at = now() - interval '5 minutes' WHERE id = $1")
        .bind(job_id)
        .execute(&pool)
        .await
        .unwrap();
    let reaped = queue::reap_stale(&pool).await.unwrap();
    assert!(reaped.contains(&job_id));

    sqlx::query("DELETE FROM jobs WHERE id = $1")
        .bind(job_id)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn movie_sync_finishes_the_original_job_without_a_successor() {
    let _fixture = QUEUE_FIXTURE.lock().await;
    let Some(pool) = pool().await else {
        eprintln!("WORKER_TEST_DATABASE_URL not set; skipping movie sync integration");
        return;
    };
    let registered_id = format!("test.movies.single.{}", Uuid::new_v4());
    let worker_id = format!("test-movies-worker-{}", Uuid::new_v4());
    sqlx::query(
        "INSERT INTO recurring_jobs (id, type, cron) VALUES ($1, 'catalog.movies.sync', NULL)",
    )
    .bind(&registered_id)
    .execute(&pool)
    .await
    .unwrap();
    let original: Uuid = sqlx::query_scalar("INSERT INTO jobs (type,status,payload,concurrency_key,recurring_job_id,locked_by,heartbeat_at,locked_at,started_at,attempts) VALUES ('catalog.movies.sync','running','{}','catalog.movies',$1,$2,now(),now(),now(),1) RETURNING id")
        .bind(&registered_id).bind(&worker_id).fetch_one(&pool).await.unwrap();
    assert!(
        !queue::mark_succeeded_with_continuation(
            &pool,
            original,
            &worker_id,
            "unexpected",
            chrono::Utc::now()
        )
        .await
        .unwrap()
    );
    assert!(
        queue::mark_succeeded(&pool, original, &worker_id, "finished")
            .await
            .unwrap()
    );
    let rows: Vec<(Uuid, String)> =
        sqlx::query_as("SELECT id,status FROM jobs WHERE recurring_job_id=$1")
            .bind(&registered_id)
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(rows, vec![(original, "succeeded".to_owned())]);
    let late_cancel: Uuid = sqlx::query_scalar("INSERT INTO jobs (type,status,payload,concurrency_key,recurring_job_id,locked_by,heartbeat_at,locked_at,started_at,attempts,cancel_requested) VALUES ('catalog.movies.sync','running','{}','catalog.movies',$1,$2,now(),now(),now(),1,true) RETURNING id")
        .bind(&registered_id).bind(&worker_id).fetch_one(&pool).await.unwrap();
    assert!(
        queue::mark_succeeded(&pool, late_cancel, &worker_id, "finished")
            .await
            .unwrap()
    );
    let status: String = sqlx::query_scalar("SELECT status FROM jobs WHERE id=$1")
        .bind(late_cancel)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(status, "cancelled");
    sqlx::query("DELETE FROM jobs WHERE recurring_job_id=$1")
        .bind(&registered_id)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM recurring_jobs WHERE id=$1")
        .bind(&registered_id)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn movie_continuation_is_atomic_unique_and_obeys_late_cancellation() {
    let _fixture = QUEUE_FIXTURE.lock().await;
    let Some(pool) = pool().await else {
        eprintln!("WORKER_TEST_DATABASE_URL not set; skipping movie continuation integration");
        return;
    };
    let registered_id = format!("test.movies.{}", Uuid::new_v4());
    let worker_id = format!("test-movies-worker-{}", Uuid::new_v4());
    sqlx::query(
        "INSERT INTO recurring_jobs (id, type, cron) VALUES ($1, 'catalog.movies.english_titles', NULL)",
    )
    .bind(&registered_id)
    .execute(&pool)
    .await
    .unwrap();
    let payload = json!({"fixture": "preserve original payload"});
    let original: Uuid = sqlx::query_scalar("INSERT INTO jobs (type,status,payload,concurrency_key,recurring_job_id,max_attempts,locked_by,heartbeat_at,locked_at,started_at,attempts) VALUES ('catalog.movies.english_titles','running',$1,'catalog.movies.english_titles',$2,5,$3,now(),now(),now(),1) RETURNING id")
        .bind(&payload).bind(&registered_id).bind(&worker_id).fetch_one(&pool).await.unwrap();
    let at = chrono::Utc::now() + chrono::Duration::minutes(2);
    assert!(
        !queue::mark_succeeded_with_continuation(&pool, original, "wrong-owner", "batch", at)
            .await
            .unwrap()
    );
    assert!(
        queue::mark_succeeded_with_continuation(&pool, original, &worker_id, "batch", at)
            .await
            .unwrap()
    );
    // A duplicate finalization after commit cannot create a second successor.
    assert!(
        !queue::mark_succeeded_with_continuation(&pool, original, &worker_id, "duplicate", at)
            .await
            .unwrap()
    );
    let (status,): (String,) = sqlx::query_as("SELECT status FROM jobs WHERE id = $1")
        .bind(original)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(status, "succeeded");
    type Successor = (
        Uuid,
        String,
        serde_json::Value,
        Option<String>,
        i32,
        chrono::DateTime<chrono::Utc>,
    );
    let successors: Vec<Successor> = sqlx::query_as("SELECT id,type,payload,concurrency_key,max_attempts,run_at FROM jobs WHERE recurring_job_id = $1 AND id <> $2")
        .bind(&registered_id).bind(original).fetch_all(&pool).await.unwrap();
    assert_eq!(successors.len(), 1);
    let (successor, kind, next_payload, key, max_attempts, run_at) = &successors[0];
    assert_eq!(kind, "catalog.movies.english_titles");
    assert_eq!(next_payload, &payload);
    assert_eq!(key.as_deref(), Some("catalog.movies.english_titles"));
    assert_eq!(*max_attempts, 5);
    assert!((*run_at - at).num_milliseconds().abs() < 2);
    // Force a rollback after the terminal UPDATE by violating a successor check.
    // This uses a temporary test-only constraint, never a production migration.
    // Emulate a real claim: a null heartbeat correctly makes the parallel
    // stale-worker integration test reap this otherwise healthy fixture.
    sqlx::query("UPDATE jobs SET status='running',locked_by=$2,heartbeat_at=now(),locked_at=now(),started_at=now(),attempts=1 WHERE id=$1")
        .bind(successor)
        .bind(&worker_id)
        .execute(&pool)
        .await
        .unwrap();
    let constraint = format!("test_no_successor_{}", Uuid::new_v4().simple());
    sqlx::query(&format!("ALTER TABLE jobs ADD CONSTRAINT {constraint} CHECK (status <> 'queued' OR recurring_job_id IS DISTINCT FROM '{registered_id}') NOT VALID"))
        .execute(&pool).await.unwrap();
    assert!(
        queue::mark_succeeded_with_continuation(&pool, *successor, &worker_id, "must rollback", at)
            .await
            .is_err()
    );
    sqlx::query(&format!("ALTER TABLE jobs DROP CONSTRAINT {constraint}"))
        .execute(&pool)
        .await
        .unwrap();
    let (still_running,): (String,) = sqlx::query_as("SELECT status FROM jobs WHERE id=$1")
        .bind(successor)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(still_running, "running");
    // A cancel arriving after the CLI exit is read in the terminal UPDATE.
    sqlx::query("UPDATE jobs SET cancel_requested=true WHERE id=$1")
        .bind(successor)
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        queue::mark_succeeded_with_continuation(&pool, *successor, &worker_id, "late cancel", at)
            .await
            .unwrap()
    );
    let (cancelled,): (String,) = sqlx::query_as("SELECT status FROM jobs WHERE id=$1")
        .bind(successor)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(cancelled, "cancelled");
    let (count,): (i64,) = sqlx::query_as("SELECT count(*) FROM jobs WHERE recurring_job_id=$1")
        .bind(&registered_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 2);
    sqlx::query("DELETE FROM jobs WHERE recurring_job_id=$1")
        .bind(&registered_id)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM recurring_jobs WHERE id=$1")
        .bind(&registered_id)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn global_capacity_serializes_claimers_and_releases_only_finished_leases() {
    let _fixture = QUEUE_FIXTURE.lock().await;
    let Ok(url) = std::env::var("WORKER_TEST_DATABASE_URL") else {
        eprintln!("WORKER_TEST_DATABASE_URL not set; skipping capacity integration");
        return;
    };
    // The claim must override a session default that would otherwise keep the
    // snapshot taken before waiting for another claimant's transaction lock.
    let pool = PgPoolOptions::new()
        .max_connections(6)
        .after_connect(|connection, _| {
            Box::pin(async move {
                sqlx::query("SET default_transaction_isolation = 'repeatable read'")
                    .execute(connection)
                    .await?;
                Ok(())
            })
        })
        .connect(&url)
        .await
        .unwrap();
    let kind = format!("test.capacity.{}", Uuid::new_v4());
    let types: Vec<String> = (1..=4).map(|n| format!("{kind}.{n}")).collect();
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "INSERT INTO jobs(type,concurrency_key) SELECT kind,kind FROM unnest($1::text[]) kind RETURNING id",
    )
    .bind(&types)
    .fetch_all(&pool)
    .await
    .unwrap();
    let (a, b, c) = tokio::join!(
        queue::claim(&pool, "capacity-a", &types, 2),
        queue::claim(&pool, "capacity-b", &types, 2),
        queue::claim(&pool, "capacity-c", &types, 2),
    );
    let admitted = [a.unwrap(), b.unwrap(), c.unwrap()];
    assert_eq!(admitted.iter().flatten().count(), 2);
    let running: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT id,locked_by FROM jobs WHERE type=ANY($1) AND status='running' ORDER BY id",
    )
    .bind(&types)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(running.len() as i64, 2);
    let queued_type: String =
        sqlx::query_scalar("SELECT type FROM jobs WHERE type=ANY($1) AND status='queued' LIMIT 1")
            .bind(&types)
            .fetch_one(&pool)
            .await
            .unwrap();
    // Capacity includes running types this particular worker cannot handle.
    assert!(
        queue::claim(&pool, "capacity-other-type", &[queued_type], 2)
            .await
            .unwrap()
            .is_none()
    );
    sqlx::query("UPDATE jobs SET cancel_requested=true WHERE id=$1")
        .bind(running[0].0)
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        queue::claim(&pool, "capacity-wait", &types, 2)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        queue::mark_cancelled(&pool, running[0].0, &running[0].1, "cancelled")
            .await
            .unwrap()
    );
    let replacement = queue::claim(&pool, "capacity-after-cancel", &types, 2)
        .await
        .unwrap()
        .unwrap();
    assert!(ids.contains(&replacement.id));
    assert!(
        queue::claim(&pool, "capacity-still-full", &types, 2)
            .await
            .unwrap()
            .is_none()
    );

    assert!(
        queue::mark_succeeded(&pool, running[1].0, &running[1].1, "done")
            .await
            .unwrap()
    );
    let fourth = queue::claim(&pool, "capacity-fourth", &types, 2)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        queue::mark_failed(
            &pool,
            replacement.id,
            "capacity-after-cancel",
            "permanent",
            Duration::ZERO,
            true
        )
        .await
        .unwrap(),
        FailureResult::Failed
    );
    let running_after_failure: i64 =
        sqlx::query_scalar("SELECT count(*) FROM jobs WHERE status='running'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(running_after_failure, 1);
    // A queued retry keeps its delay but no longer consumes a running slot.
    assert_eq!(
        queue::mark_failed(
            &pool,
            fourth.id,
            "capacity-fourth",
            "retry",
            Duration::from_secs(60),
            false
        )
        .await
        .unwrap(),
        FailureResult::Retrying
    );
    assert!(
        queue::claim(&pool, "capacity-backoff", &types, 2)
            .await
            .unwrap()
            .is_none()
    );
    sqlx::query("UPDATE jobs SET run_at=now()-interval '1 second' WHERE id=$1")
        .bind(fourth.id)
        .execute(&pool)
        .await
        .unwrap();
    let resumed = queue::claim(&pool, "capacity-resumed", &types, 2)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(resumed.id, fourth.id);
    sqlx::query("UPDATE jobs SET heartbeat_at=now()-interval '2 minutes' WHERE id=$1")
        .bind(fourth.id)
        .execute(&pool)
        .await
        .unwrap();
    assert!(queue::reap_stale(&pool).await.unwrap().contains(&fourth.id));
    let recovered = queue::claim(&pool, "capacity-recovered", &types, 2)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered.id, fourth.id);
    assert!(
        queue::requeue_for_shutdown(
            &pool,
            recovered.id,
            "capacity-recovered",
            queue::LogLevel::Info,
            "paused"
        )
        .await
        .unwrap()
    );
    assert!(
        queue::claim(&pool, "capacity-restarted", &types, 2)
            .await
            .unwrap()
            .is_some()
    );
    sqlx::query("DELETE FROM jobs WHERE type=ANY($1)")
        .bind(&types)
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;
}

#[tokio::test]
async fn active_keys_stay_unique_and_pruning_preserves_live_workers_and_history() {
    let _fixture = QUEUE_FIXTURE.lock().await;
    let Some(pool) = pool().await else {
        eprintln!("WORKER_TEST_DATABASE_URL not set; skipping worker pruning integration");
        return;
    };
    let prefix = format!("test.prune.{}", Uuid::new_v4());
    let stale = format!("{prefix}.stale");
    let recent = format!("{prefix}.recent");
    let active = format!("{prefix}.active");
    for (id, age) in [(&stale, 7200.0), (&recent, 1800.0), (&active, 7200.0)] {
        sqlx::query("INSERT INTO workers(id,hostname,version,started_at,last_seen_at) VALUES($1,'fixture','test',now()-interval '1 day',now()-make_interval(secs=>$2))")
            .bind(id).bind(age).execute(&pool).await.unwrap();
    }
    let mut tx = pool.begin().await.unwrap();
    let one = queue::enqueue_in_tx(&mut tx, &prefix, &json!({}), Some(&prefix), None)
        .await
        .unwrap()
        .unwrap();
    assert!(
        queue::enqueue_in_tx(&mut tx, &prefix, &json!({}), Some(&prefix), None)
            .await
            .unwrap()
            .is_none()
    );
    tx.commit().await.unwrap();
    let claimed = queue::claim(&pool, &active, std::slice::from_ref(&prefix), 2)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(claimed.id, one);
    assert_eq!(queue::prune_workers(&pool).await.unwrap(), 1);
    let remaining: Vec<String> =
        sqlx::query_scalar("SELECT id FROM workers WHERE id LIKE $1 ORDER BY id")
            .bind(format!("{prefix}%"))
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(remaining, vec![active.clone(), recent.clone()]);
    assert!(
        queue::mark_succeeded(&pool, one, &active, "done")
            .await
            .unwrap()
    );
    assert_eq!(queue::prune_workers(&pool).await.unwrap(), 1);
    let history: (String, String, i64) = sqlx::query_as("SELECT status,locked_by,(SELECT count(*) FROM job_logs WHERE job_id=$1) FROM jobs WHERE id=$1")
        .bind(one).fetch_one(&pool).await.unwrap();
    assert_eq!(history.0, "succeeded");
    assert_eq!(history.1, active);
    assert!(history.2 >= 2);
    sqlx::query("DELETE FROM jobs WHERE id=$1")
        .bind(one)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM workers WHERE id LIKE $1")
        .bind(format!("{prefix}%"))
        .execute(&pool)
        .await
        .unwrap();
}

struct SharedKeyTestHandler {
    job_type: &'static str,
    concurrency_key: String,
}

#[async_trait]
impl JobHandler for SharedKeyTestHandler {
    fn job_type(&self) -> &'static str {
        self.job_type
    }

    fn concurrency_key(&self, _payload: &Value) -> Option<String> {
        Some(self.concurrency_key.clone())
    }

    async fn run(&self, _ctx: &JobContext) -> anyhow::Result<JobOutcome> {
        Ok(JobOutcome::Completed)
    }
}

#[tokio::test]
async fn recurring_conflict_defers_for_different_job_and_skips_for_same_job() {
    let _fixture = QUEUE_FIXTURE.lock().await;
    let Some(pool) = pool().await else {
        eprintln!("WORKER_TEST_DATABASE_URL not set; skipping recurring conflict integration");
        return;
    };

    const TARGET_TYPE: &str = "test.scheduler.conflict.target";
    const BLOCKER_TYPE: &str = "test.scheduler.conflict.blocker";

    let suffix = Uuid::new_v4();
    let recurring_id = format!("test.scheduler.conflict.{suffix}");
    let shared_key = format!("test.scheduler.key.{suffix}");

    let mut registry = Registry::new();
    registry.register(SharedKeyTestHandler {
        job_type: TARGET_TYPE,
        concurrency_key: shared_key.clone(),
    });

    sqlx::query(
        "INSERT INTO recurring_jobs (id, type, cron, enabled, next_run_at) \
         VALUES ($1, $2, '0 3 * * *', true, now() - interval '1 minute')",
    )
    .bind(&recurring_id)
    .bind(TARGET_TYPE)
    .execute(&pool)
    .await
    .unwrap();

    let original_due: DateTime<Utc> =
        sqlx::query_scalar("SELECT next_run_at FROM recurring_jobs WHERE id = $1")
            .bind(&recurring_id)
            .fetch_one(&pool)
            .await
            .unwrap();

    // 1. A different job holding the shared concurrency key (queued) defers
    // the recurring run without advancing next_run_at.
    let blocker_id: Uuid = sqlx::query_scalar(
        "INSERT INTO jobs (type, status, concurrency_key) \
         VALUES ($1, 'queued', $2) RETURNING id",
    )
    .bind(BLOCKER_TYPE)
    .bind(&shared_key)
    .fetch_one(&pool)
    .await
    .unwrap();

    scheduler::tick(&pool, &registry).await.unwrap();

    let due_after_queued_blocker: DateTime<Utc> =
        sqlx::query_scalar("SELECT next_run_at FROM recurring_jobs WHERE id = $1")
            .bind(&recurring_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(due_after_queued_blocker, original_due);
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM jobs WHERE recurring_job_id = $1")
        .bind(&recurring_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 0);

    // 2. While that different job is running, the recurring run stays deferred.
    sqlx::query(
        "UPDATE jobs SET status = 'running', locked_by = 'conflict-test', \
         locked_at = now(), heartbeat_at = now(), started_at = now(), attempts = 1 \
         WHERE id = $1",
    )
    .bind(blocker_id)
    .execute(&pool)
    .await
    .unwrap();

    scheduler::tick(&pool, &registry).await.unwrap();

    let due_after_running_blocker: DateTime<Utc> =
        sqlx::query_scalar("SELECT next_run_at FROM recurring_jobs WHERE id = $1")
            .bind(&recurring_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(due_after_running_blocker, original_due);

    // 3. Once the blocker completes, the next tick enqueues the deferred job
    // once and advances next_run_at into the future.
    sqlx::query("UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = $1")
        .bind(blocker_id)
        .execute(&pool)
        .await
        .unwrap();

    scheduler::tick(&pool, &registry).await.unwrap();

    let enqueued: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM jobs WHERE recurring_job_id = $1")
        .bind(&recurring_id)
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(enqueued.len(), 1);
    let enqueued_id = enqueued[0];
    let (due_after_enqueue, last_job_id): (DateTime<Utc>, Option<Uuid>) =
        sqlx::query_as("SELECT next_run_at, last_job_id FROM recurring_jobs WHERE id = $1")
            .bind(&recurring_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(due_after_enqueue > Utc::now());
    assert_eq!(last_job_id, Some(enqueued_id));

    // 4. If the same recurring job is still active when next due, skip and
    // advance next_run_at instead of stacking another run.
    sqlx::query(
        "UPDATE jobs SET status = 'running', locked_by = 'conflict-test', \
         locked_at = now(), heartbeat_at = now(), started_at = now(), attempts = 1 \
         WHERE id = $1",
    )
    .bind(enqueued_id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE recurring_jobs SET next_run_at = now() - interval '1 minute' WHERE id = $1",
    )
    .bind(&recurring_id)
    .execute(&pool)
    .await
    .unwrap();

    scheduler::tick(&pool, &registry).await.unwrap();

    let due_after_same_active: DateTime<Utc> =
        sqlx::query_scalar("SELECT next_run_at FROM recurring_jobs WHERE id = $1")
            .bind(&recurring_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(due_after_same_active > Utc::now());
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM jobs WHERE recurring_job_id = $1")
        .bind(&recurring_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 1);

    // 5. A manually enqueued active job of the same type (recurring_job_id IS NULL)
    // also counts as the same job and skips + advances next_run_at.
    sqlx::query("UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = $1")
        .bind(enqueued_id)
        .execute(&pool)
        .await
        .unwrap();
    let manual_same_id: Uuid = sqlx::query_scalar(
        "INSERT INTO jobs (type, status, concurrency_key, locked_by, locked_at, heartbeat_at, started_at, attempts) \
         VALUES ($1, 'running', $2, 'conflict-test', now(), now(), now(), 1) RETURNING id",
    )
    .bind(TARGET_TYPE)
    .bind(&shared_key)
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE recurring_jobs SET next_run_at = now() - interval '1 minute' WHERE id = $1",
    )
    .bind(&recurring_id)
    .execute(&pool)
    .await
    .unwrap();

    scheduler::tick(&pool, &registry).await.unwrap();

    let due_after_manual_same: DateTime<Utc> =
        sqlx::query_scalar("SELECT next_run_at FROM recurring_jobs WHERE id = $1")
            .bind(&recurring_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(due_after_manual_same > Utc::now());
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM jobs WHERE recurring_job_id = $1")
        .bind(&recurring_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 1);

    sqlx::query("DELETE FROM jobs WHERE id = ANY($1)")
        .bind([blocker_id, enqueued_id, manual_same_id])
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM recurring_jobs WHERE id = $1")
        .bind(&recurring_id)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn single_run_tv_jobs_keep_the_same_id_through_resume_and_never_continue() {
    let _fixture = QUEUE_FIXTURE.lock().await;
    let Some(pool) = pool().await else {
        return;
    };
    for (kind, key) in [
        (
            "catalog.tv-series.popularity.refresh",
            "catalog.tv-series.popularity",
        ),
        ("search.tv-series.sync", "search.tv-series.index"),
    ] {
        let registered = format!("test.tv.single.{}", Uuid::new_v4());
        let worker = format!("test-tv-worker-{}", Uuid::new_v4());
        sqlx::query("INSERT INTO recurring_jobs(id,type,cron) VALUES($1,$2,NULL)")
            .bind(&registered)
            .bind(kind)
            .execute(&pool)
            .await
            .unwrap();
        let original: Uuid = sqlx::query_scalar("INSERT INTO jobs(type,status,payload,checkpoint,concurrency_key,recurring_job_id,locked_by,heartbeat_at,started_at,attempts) VALUES($1,'running','{}','{\"cohort\":1}',$2,$3,$4,now(),now()-interval '3 days',1) RETURNING id")
            .bind(kind).bind(key).bind(&registered).bind(&worker).fetch_one(&pool).await.unwrap();
        assert!(
            !queue::mark_succeeded_with_continuation(
                &pool,
                original,
                &worker,
                "forbidden TV handoff",
                Utc::now()
            )
            .await
            .unwrap()
        );
        assert_eq!(
            queue::heartbeat_job(&pool, original, &worker)
                .await
                .unwrap(),
            Held::Yes {
                cancel_requested: false
            }
        );
        assert!(
            queue::requeue_for_shutdown(
                &pool,
                original,
                &worker,
                queue::LogLevel::Info,
                "paused for shutdown"
            )
            .await
            .unwrap()
        );
        let resumed = queue::claim(&pool, &worker, &[kind.into()], 4)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(resumed.id, original);
        assert_eq!(resumed.attempts, 1, "shutdown does not consume an attempt");
        assert_eq!(resumed.checkpoint, Some(json!({"cohort":1})));
        assert_eq!(
            resumed.payload,
            json!({}),
            "legacy queued empty payloads resume"
        );
        assert!(
            queue::mark_succeeded(&pool, original, &worker, "all assigned work complete")
                .await
                .unwrap()
        );
        let (status, count, next_run): (String, i64, Option<DateTime<Utc>>) = sqlx::query_as("SELECT j.status,(SELECT count(*) FROM jobs WHERE recurring_job_id=$2),r.next_run_at FROM jobs j JOIN recurring_jobs r ON r.id=$2 WHERE j.id=$1")
            .bind(original).bind(&registered).fetch_one(&pool).await.unwrap();
        assert_eq!(status, "succeeded");
        assert_eq!(count, 1, "completion cannot create a successor");
        assert!(
            next_run.is_none(),
            "completion cannot wake or rewrite another registration"
        );
        sqlx::query("DELETE FROM jobs WHERE recurring_job_id=$1")
            .bind(&registered)
            .execute(&pool)
            .await
            .unwrap();
        let cancelled: Uuid = sqlx::query_scalar("INSERT INTO jobs(type,status,concurrency_key,recurring_job_id,locked_by,heartbeat_at,cancel_requested) VALUES($1,'running',$2,$3,$4,now(),true) RETURNING id")
            .bind(kind).bind(key).bind(&registered).bind(&worker).fetch_one(&pool).await.unwrap();
        assert!(
            queue::mark_succeeded(&pool, cancelled, &worker, "late finish")
                .await
                .unwrap()
        );
        let status: String = sqlx::query_scalar("SELECT status FROM jobs WHERE id=$1")
            .bind(cancelled)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(
            status, "cancelled",
            "a late cancel wins TV success finalization"
        );
        sqlx::query("UPDATE jobs SET status='running',cancel_requested=true,finished_at=NULL,attempts=1 WHERE id=$1")
            .bind(cancelled).execute(&pool).await.unwrap();
        assert_eq!(
            queue::mark_failed(
                &pool,
                cancelled,
                &worker,
                "child observed cancel",
                Duration::from_secs(30),
                false
            )
            .await
            .unwrap(),
            FailureResult::Cancelled
        );
        let (status, error): (String, Option<String>) =
            sqlx::query_as("SELECT status,error FROM jobs WHERE id=$1")
                .bind(cancelled)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(
            status, "cancelled",
            "a child lease/cancel error cannot turn user cancellation into a retry"
        );
        assert!(error.is_none());
        sqlx::query("DELETE FROM jobs WHERE recurring_job_id=$1")
            .bind(&registered)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM recurring_jobs WHERE id=$1")
            .bind(&registered)
            .execute(&pool)
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn tv_slices_hand_off_atomically_and_deferrals_keep_the_retry_budget() {
    let _fixture = QUEUE_FIXTURE.lock().await;
    let Some(pool) = pool().await else {
        return;
    };
    for (kind, key) in [
        ("catalog.tv-series.sync", "catalog.tv-series"),
        ("catalog.tv-series.cast.refresh", "catalog.tv-series.cast"),
    ] {
        let registered = format!("test.tv.handoff.{}", Uuid::new_v4());
        let worker = format!("test-tv-worker-{}", Uuid::new_v4());
        sqlx::query("INSERT INTO recurring_jobs(id,type,cron) VALUES($1,$2,NULL)")
            .bind(&registered)
            .bind(kind)
            .execute(&pool)
            .await
            .unwrap();
        // A retry admitted by the previous worker generation looks the same: an
        // empty payload with some attempts already used.
        let original: Uuid = sqlx::query_scalar("INSERT INTO jobs(type,status,payload,concurrency_key,recurring_job_id,locked_by,heartbeat_at,locked_at,started_at,attempts) VALUES($1,'running','{}',$2,$3,$4,now(),now(),now(),3) RETURNING id")
            .bind(kind).bind(key).bind(&registered).bind(&worker).fetch_one(&pool).await.unwrap();
        let at = Utc::now() + chrono::Duration::minutes(2);
        assert!(
            !queue::mark_succeeded_with_continuation(&pool, original, "wrong-owner", "slice", at)
                .await
                .unwrap()
        );
        assert!(
            queue::mark_succeeded_with_continuation(&pool, original, &worker, "slice", at)
                .await
                .unwrap(),
            "{kind} must finalize instead of silently expiring its lease"
        );
        assert!(
            !queue::mark_succeeded_with_continuation(&pool, original, &worker, "duplicate", at)
                .await
                .unwrap()
        );
        assert_eq!(job_status(&pool, original).await, "succeeded");
        let successors = queued_successors(&pool, &registered).await;
        assert_eq!(successors.len(), 1);
        let (next, attempts, run_at) = successors[0];
        assert_eq!(attempts, 0, "a slice with progress renews the retry budget");
        assert!((run_at - at).num_milliseconds().abs() < 2);
        let mut tx = pool.begin().await.unwrap();
        assert!(
            queue::enqueue_in_tx(&mut tx, kind, &json!({}), Some(key), Some(&registered))
                .await
                .unwrap()
                .is_none(),
            "a queued successor must keep a second chain from starting"
        );
        tx.rollback().await.unwrap();

        // A failing successor insert rolls the terminal status back.
        hold(&pool, next, &worker, 1).await;
        let constraint = format!("test_tv_no_successor_{}", Uuid::new_v4().simple());
        sqlx::query(&format!("ALTER TABLE jobs ADD CONSTRAINT {constraint} CHECK(status<>'queued' OR recurring_job_id IS DISTINCT FROM '{registered}') NOT VALID")).execute(&pool).await.unwrap();
        let rejected =
            queue::mark_succeeded_with_continuation(&pool, next, &worker, "must roll back", at)
                .await;
        sqlx::query(&format!("ALTER TABLE jobs DROP CONSTRAINT {constraint}"))
            .execute(&pool)
            .await
            .unwrap();
        assert!(rejected.is_err());
        assert_eq!(job_status(&pool, next).await, "running");

        // A provider that refuses every slice still exhausts the attempts of the chain.
        let mut current = next;
        for used in [1, 2] {
            hold(&pool, current, &worker, used).await;
            let failed = queue::mark_failed(
                &pool,
                current,
                &worker,
                "provider refused",
                Duration::ZERO,
                false,
            )
            .await
            .unwrap();
            assert_eq!(failed, FailureResult::Retrying);
            hold(&pool, current, &worker, used + 1).await;
            assert!(
                queue::mark_deferred(&pool, current, &worker, "waiting", at)
                    .await
                    .unwrap()
            );
            assert_eq!(job_status(&pool, current).await, "succeeded");
            let successors = queued_successors(&pool, &registered).await;
            assert_eq!(successors.len(), 1);
            assert_eq!(successors[0].1, used, "failed attempts carry over");
            current = successors[0].0;
        }
        hold(&pool, current, &worker, 3).await;
        assert_eq!(
            queue::mark_failed(
                &pool,
                current,
                &worker,
                "provider refused",
                Duration::ZERO,
                false
            )
            .await
            .unwrap(),
            FailureResult::Failed
        );

        // A cancel that races the child exit wins and ends the chain.
        for deferred in [false, true] {
            let cancelled: Uuid = sqlx::query_scalar("INSERT INTO jobs(type,status,concurrency_key,recurring_job_id,locked_by,heartbeat_at,attempts,cancel_requested) VALUES($1,'running',$2,$3,$4,now(),1,true) RETURNING id")
                .bind(kind).bind(key).bind(&registered).bind(&worker).fetch_one(&pool).await.unwrap();
            let done = if deferred {
                queue::mark_deferred(&pool, cancelled, &worker, "late cancel", at).await
            } else {
                queue::mark_succeeded_with_continuation(
                    &pool,
                    cancelled,
                    &worker,
                    "late cancel",
                    at,
                )
                .await
            };
            assert!(done.unwrap());
            assert_eq!(job_status(&pool, cancelled).await, "cancelled");
            assert!(queued_successors(&pool, &registered).await.is_empty());
        }
        sqlx::query("DELETE FROM jobs WHERE recurring_job_id=$1")
            .bind(&registered)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM recurring_jobs WHERE id=$1")
            .bind(&registered)
            .execute(&pool)
            .await
            .unwrap();
    }
}

async fn job_status(pool: &PgPool, id: Uuid) -> String {
    sqlx::query_scalar("SELECT status FROM jobs WHERE id=$1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn queued_successors(pool: &PgPool, registered: &str) -> Vec<(Uuid, i32, DateTime<Utc>)> {
    sqlx::query_as(
        "SELECT id,attempts,run_at FROM jobs WHERE recurring_job_id=$1 AND status='queued'",
    )
    .bind(registered)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Puts a job into the state right after a claim, without waiting for its run_at.
async fn hold(pool: &PgPool, id: Uuid, worker: &str, attempts: i32) {
    sqlx::query("UPDATE jobs SET status='running',locked_by=$2,heartbeat_at=now(),locked_at=now(),started_at=now(),attempts=$3 WHERE id=$1")
        .bind(id).bind(worker).bind(attempts).execute(pool).await.unwrap();
}

#[tokio::test]
async fn a_daily_tick_during_a_tv_chain_starts_one_chain_after_it_ends() {
    let _fixture = QUEUE_FIXTURE.lock().await;
    let Some(pool) = pool().await else {
        return;
    };
    const KIND: &str = "catalog.tv-series.cast.refresh";
    let suffix = Uuid::new_v4();
    let registered = format!("test.tv.chain.{suffix}");
    let key = format!("test.tv.chain.key.{suffix}");
    let mut registry = Registry::new();
    registry.register(SharedKeyTestHandler {
        job_type: KIND,
        concurrency_key: key.clone(),
    });
    sqlx::query("INSERT INTO recurring_jobs(id,type,cron,enabled,next_run_at) VALUES($1,$2,'0 3 * * *',true,now()-interval '1 minute')")
        .bind(&registered).bind(KIND).execute(&pool).await.unwrap();
    let slice: Uuid = sqlx::query_scalar("INSERT INTO jobs(type,status,concurrency_key,recurring_job_id,run_at) VALUES($1,'queued',$2,$3,now()+interval '5 minutes') RETURNING id")
        .bind(KIND).bind(&key).bind(&registered).fetch_one(&pool).await.unwrap();
    let state = async || -> (bool, i64) {
        sqlx::query_as("SELECT next_run_at<=now(),(SELECT count(*) FROM jobs WHERE recurring_job_id=$1) FROM recurring_jobs WHERE id=$1")
            .bind(&registered).fetch_one(&pool).await.unwrap()
    };
    scheduler::tick(&pool, &registry).await.unwrap();
    assert_eq!(
        state().await,
        (true, 1),
        "the occurrence waits for the chain"
    );
    // The last slice finishes after the occurrence was due and has no successor.
    sqlx::query("UPDATE jobs SET status='succeeded',finished_at=now() WHERE id=$1")
        .bind(slice)
        .execute(&pool)
        .await
        .unwrap();
    scheduler::tick(&pool, &registry).await.unwrap();
    assert_eq!(state().await, (false, 2), "the occurrence is not lost");
    scheduler::tick(&pool, &registry).await.unwrap();
    assert_eq!(state().await, (false, 2), "and it runs only once");
    // Cancelling a chain also settles the occurrence that waited for it.
    sqlx::query("UPDATE recurring_jobs SET next_run_at=now()-interval '1 minute' WHERE id=$1")
        .bind(&registered)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE jobs SET status='cancelled',finished_at=now() WHERE recurring_job_id=$1 AND status='queued'")
        .bind(&registered).execute(&pool).await.unwrap();
    scheduler::tick(&pool, &registry).await.unwrap();
    assert_eq!(
        state().await,
        (false, 2),
        "a cancelled chain does not restart"
    );
    sqlx::query("DELETE FROM jobs WHERE recurring_job_id=$1")
        .bind(&registered)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM recurring_jobs WHERE id=$1")
        .bind(&registered)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn single_run_tv_scheduler_skips_active_retries_and_completed_drain_occurrences() {
    let _fixture = QUEUE_FIXTURE.lock().await;
    let Some(pool) = pool().await else {
        return;
    };
    const KIND: &str = "search.tv-series.sync";
    let suffix = Uuid::new_v4();
    let registered = format!("test.tv.daily.{suffix}");
    let key = format!("test.tv.daily.key.{suffix}");
    let mut registry = Registry::new();
    registry.register(SharedKeyTestHandler {
        job_type: KIND,
        concurrency_key: key.clone(),
    });
    sqlx::query("INSERT INTO recurring_jobs(id,type,cron,enabled,next_run_at) VALUES($1,$2,'0 3 * * *',true,now()-interval '2 days')")
        .bind(&registered).bind(KIND).execute(&pool).await.unwrap();
    let original: Uuid = sqlx::query_scalar("INSERT INTO jobs(type,status,payload,concurrency_key,recurring_job_id,started_at,run_at) VALUES($1,'queued','{}',$2,$3,now()-interval '3 days',now()+interval '5 minutes') RETURNING id")
        .bind(KIND).bind(&key).bind(&registered).fetch_one(&pool).await.unwrap();
    scheduler::tick(&pool, &registry).await.unwrap();
    let (next, count): (DateTime<Utc>, i64) = sqlx::query_as("SELECT next_run_at,(SELECT count(*) FROM jobs WHERE recurring_job_id=$1) FROM recurring_jobs WHERE id=$1")
        .bind(&registered).fetch_one(&pool).await.unwrap();
    assert!(next > Utc::now());
    assert_eq!(count, 1, "a queued retry reserves the daily run");
    // Simulate scheduler downtime while an old generation drains across days.
    sqlx::query("UPDATE recurring_jobs SET next_run_at=now()-interval '2 days' WHERE id=$1")
        .bind(&registered)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE jobs SET status='succeeded',finished_at=now() WHERE id=$1")
        .bind(original)
        .execute(&pool)
        .await
        .unwrap();
    scheduler::tick(&pool, &registry).await.unwrap();
    let (next, count): (DateTime<Utc>, i64) = sqlx::query_as("SELECT next_run_at,(SELECT count(*) FROM jobs WHERE recurring_job_id=$1) FROM recurring_jobs WHERE id=$1")
        .bind(&registered).fetch_one(&pool).await.unwrap();
    assert!(next > Utc::now());
    assert_eq!(
        count, 1,
        "a just-completed long run covers its missed cron slots"
    );
    // A new cron occurrence after the last completion still gets one catch-up run.
    sqlx::query("UPDATE recurring_jobs SET next_run_at=now()-interval '2 days' WHERE id=$1")
        .bind(&registered)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE jobs SET finished_at=now()-interval '1 day' WHERE id=$1")
        .bind(original)
        .execute(&pool)
        .await
        .unwrap();
    scheduler::tick(&pool, &registry).await.unwrap();
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM jobs WHERE recurring_job_id=$1")
        .bind(&registered)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 2);
    sqlx::query("DELETE FROM jobs WHERE recurring_job_id=$1")
        .bind(&registered)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM recurring_jobs WHERE id=$1")
        .bind(&registered)
        .execute(&pool)
        .await
        .unwrap();
}
