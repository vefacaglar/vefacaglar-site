use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use async_trait::async_trait;
use serde_json::{Value, json};

use super::*;
use crate::handler::is_permanent;

#[derive(Default)]
struct FakeIo {
    stop: AtomicBool,
    logs: Mutex<Vec<String>>,
    progress: Mutex<Vec<Progress>>,
    checkpoints: Mutex<Vec<Value>>,
}

#[async_trait]
impl JobIo for FakeIo {
    fn should_stop(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }
    fn is_cancel_requested(&self) -> bool {
        self.should_stop()
    }
    async fn log(&self, _level: LogLevel, message: &str) {
        self.logs.lock().unwrap().push(message.into());
    }
    async fn progress(&self, progress: &Progress) -> Result<()> {
        self.progress.lock().unwrap().push(progress.clone());
        Ok(())
    }
    async fn checkpoint(&self, progress: &Progress, checkpoint: Value) -> Result<()> {
        self.progress.lock().unwrap().push(progress.clone());
        self.checkpoints.lock().unwrap().push(checkpoint);
        Ok(())
    }
}

#[test]
fn payload_and_shared_indexing_lock_are_fixed() {
    assert!(validate_payload(&json!({})).is_ok());
    for payload in [json!(null), json!([]), json!({"command":"other"})] {
        assert!(is_permanent(&validate_payload(&payload).unwrap_err()));
    }
    assert_eq!(CatalogPopularityHandler.job_type(), JOB_TYPE);
    assert_eq!(
        CatalogPopularityHandler.concurrency_key(&json!({})),
        Some("search.index".into())
    );
}

#[test]
fn only_controlled_output_is_forwarded_and_secrets_are_redacted() {
    assert_eq!(safe_line("unexpected raw provider output", &[]), None);
    let safe = safe_line(
        "[catalog:popularity] failed: exact-private-value password=another-private",
        &["exact-private-value".into()],
    )
    .unwrap();
    assert!(!safe.contains("exact-private-value"));
    assert!(!safe.contains("another-private"));
    assert!(safe.contains("redacted"));
}

#[tokio::test]
async fn oversized_output_is_discarded_without_leaking_partial_values() {
    let raw = format!(
        "{PREFIX}{}\n{PREFIX}done\n",
        "private".repeat(MAX_LINE_BYTES)
    );
    let mut reader = BufReader::new(raw.as_bytes());
    assert!(
        bounded_line(&mut reader)
            .await
            .unwrap()
            .unwrap()
            .contains("details omitted")
    );
    assert_eq!(
        bounded_line(&mut reader).await.unwrap(),
        Some(format!("{PREFIX}done"))
    );
    assert_eq!(bounded_line(&mut reader).await.unwrap(), None);
}

#[cfg(unix)]
fn shell(script: &str) -> Command {
    // Static test fixtures only. Production never invokes a shell.
    let mut command = Command::new("sh");
    command.arg("-c").arg(script);
    command
}

#[cfg(unix)]
#[tokio::test]
async fn subprocess_success_drains_stdout_and_stderr_before_completion() {
    let io = FakeIo::default();
    let result = run_command(&io, shell("printf '[catalog:popularity] done\\n'; printf '[catalog:popularity] warning: secret=hidden\\n' >&2"), &[]).await.unwrap();
    assert_eq!(result, JobOutcome::Completed);
    let logs = io.logs.lock().unwrap();
    assert_eq!(logs.len(), 2);
    assert!(logs.iter().any(|line| line.contains("done")));
    assert!(logs.iter().all(|line| !line.contains("hidden")));
}

#[cfg(unix)]
#[tokio::test]
async fn subprocess_failure_is_retryable_and_missing_runtime_is_permanent() {
    let io = FakeIo::default();
    let error = run_command(&io, shell("exit 7"), &[]).await.unwrap_err();
    assert!(!is_permanent(&error));
    let error = run_command(&io, Command::new("/missing/catalog/node-runtime"), &[])
        .await
        .unwrap_err();
    assert!(is_permanent(&error));
}

#[cfg(unix)]
#[tokio::test]
async fn cancellation_kills_and_reaps_the_child_without_waiting_for_its_work() {
    let io = std::sync::Arc::new(FakeIo::default());
    let cancel = io.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        cancel.stop.store(true, Ordering::SeqCst);
    });
    let result = tokio::time::timeout(
        Duration::from_secs(3),
        run_command(
            io.as_ref(),
            shell("printf '[catalog:popularity] pid: %s\\n' \"$$\"; exec sleep 60"),
            &[],
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(result, JobOutcome::Interrupted);
    let pid = io
        .logs
        .lock()
        .unwrap()
        .iter()
        .find_map(|line| line.split("pid: ").nth(1).map(str::to_owned))
        .expect("child pid was logged");
    let alive = std::process::Command::new("kill")
        .args(["-0", &pid])
        .stderr(Stdio::null())
        .status()
        .unwrap()
        .success();
    assert!(
        !alive,
        "child must be killed and reaped before interruption returns"
    );
}

#[tokio::test]
async fn a_stopped_job_does_not_spawn_a_child() {
    let io = FakeIo::default();
    io.stop.store(true, Ordering::SeqCst);
    assert_eq!(
        run_command(&io, Command::new("/missing/runtime"), &[])
            .await
            .unwrap(),
        JobOutcome::Interrupted
    );
}

#[cfg(unix)]
#[tokio::test]
async fn movie_windows_never_request_a_successor_job() {
    let io = FakeIo::default();
    let summary = r#"printf '[catalog:movies] result {"hasMore":true,"progressMade":true,"nextRunAt":null}\n'"#;
    let result = run_command_with_spec(&io, shell(summary), &[], &MOVIES)
        .await
        .unwrap();
    assert_eq!(result, JobOutcome::Completed);
    let failed = format!("{summary}; exit 7");
    assert!(
        run_command_with_spec(&io, shell(&failed), &[], &MOVIES)
            .await
            .is_err()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn movie_hard_deadline_kills_child_and_yields_without_retry() {
    static SHORT_MOVIES: CliSpec = CliSpec {
        deadline: Some(Duration::from_millis(10)),
        ..MOVIES
    };
    let io = FakeIo::default();
    let result = tokio::time::timeout(
        Duration::from_secs(3),
        run_command_with_spec(&io, shell("exec sleep 60"), &[], &SHORT_MOVIES),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(result, JobOutcome::Completed);
    assert!(
        io.logs
            .lock()
            .unwrap()
            .iter()
            .any(|line| line.contains("safety limit"))
    );
}

#[cfg(unix)]
#[tokio::test]
async fn only_the_title_cli_prefix_can_continue_the_title_job() {
    let io = FakeIo::default();
    let titles = r#"printf '[catalog:movie-titles] result {"hasMore":true,"progressMade":true,"nextRunAt":null}\n'"#;
    assert!(matches!(
        run_command_with_spec(&io, shell(titles), &[], &MOVIE_TITLES)
            .await
            .unwrap(),
        JobOutcome::CompletedWithContinuation { .. }
    ));
    let foreign = r#"printf '[catalog:movies] result {"hasMore":true,"progressMade":true,"nextRunAt":null}\n'"#;
    assert_eq!(
        run_command_with_spec(&io, shell(foreign), &[], &MOVIE_TITLES)
            .await
            .unwrap(),
        JobOutcome::Completed
    );
    let done = r#"printf '[catalog:movie-titles] result {"hasMore":false,"progressMade":true,"nextRunAt":null}\n'"#;
    assert_eq!(
        run_command_with_spec(&io, shell(done), &[], &MOVIE_TITLES)
            .await
            .unwrap(),
        JobOutcome::Completed
    );
}

#[cfg(unix)]
#[tokio::test]
async fn movie_interest_output_cannot_create_a_catalog_continuation() {
    let io = FakeIo::default();
    let fixture = r#"printf '[catalog:movie-interest] result {"hasMore":true,"progressMade":true,"nextRunAt":null}\n'"#;
    let result = run_command_with_spec(&io, shell(fixture), &[], &MOVIE_POPULARITY)
        .await
        .unwrap();
    assert_eq!(result, JobOutcome::Completed);
}

#[cfg(unix)]
#[tokio::test]
async fn tv_slices_hand_off_and_keep_a_deferral_distinct_from_progress() {
    for spec in [&TV_CATALOG, &TV_CAST] {
        let run = async |result: &str| {
            let script = format!("printf '%s\\n' '{}result {result}'", spec.prefix);
            run_command_with_spec(&FakeIo::default(), shell(&script), &[], spec)
                .await
                .unwrap()
        };
        let at = chrono::Utc::now() + chrono::Duration::minutes(20);
        let at_json = at.to_rfc3339();
        assert!(matches!(
            run(r#"{"shows":60,"hasMore":true,"progressMade":true,"deferred":false,"nextRunAt":null}"#).await,
            JobOutcome::CompletedWithContinuation { .. }
        ));
        assert_eq!(
            run(&format!(
                r#"{{"hasMore":true,"progressMade":false,"deferred":true,"nextRunAt":"{at_json}"}}"#
            ))
            .await,
            JobOutcome::Deferred { run_at: at }
        );
        for ended in [
            r#"{"hasMore":false,"progressMade":true,"deferred":false,"nextRunAt":null}"#,
            r#"{"hasMore":true,"progressMade":false,"nextRunAt":null}"#,
        ] {
            assert_eq!(run(ended).await, JobOutcome::Completed);
        }
        let failed = format!(
            "printf '{}result {{\"hasMore\":true,\"progressMade\":true,\"nextRunAt\":null}}\\n'; exit 1",
            spec.prefix
        );
        assert!(
            run_command_with_spec(&FakeIo::default(), shell(&failed), &[], spec)
                .await
                .is_err()
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn an_overrunning_tv_slice_is_killed_and_retried() {
    static SHORT_CAST: CliSpec = CliSpec {
        deadline: Some(Duration::from_millis(10)),
        ..TV_CAST
    };
    let error = tokio::time::timeout(
        Duration::from_secs(3),
        run_command_with_spec(&FakeIo::default(), shell("exec sleep 60"), &[], &SHORT_CAST),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert!(!is_permanent(&error));
}

#[cfg(unix)]
#[tokio::test]
async fn single_run_tv_output_never_requests_another_job() {
    for spec in [&TV_POPULARITY, &TV_SEARCH] {
        let io = FakeIo::default();
        let script = format!(
            "printf '{}result {{\"hasMore\":true,\"progressMade\":true,\"nextRunAt\":null}}\\n'",
            spec.prefix
        );
        assert_eq!(
            run_command_with_spec(&io, shell(&script), &[], spec)
                .await
                .unwrap(),
            JobOutcome::Completed
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn cancellation_stops_a_tv_child_without_waiting_for_its_lifetime() {
    let io = FakeIo::default();
    let stop = async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        io.stop.store(true, Ordering::SeqCst);
    };
    let run = run_command_with_spec(&io, shell("exec sleep 600"), &[], &TV_CATALOG);
    let (result, ()) =
        tokio::time::timeout(Duration::from_secs(3), async { tokio::join!(run, stop) })
            .await
            .unwrap();
    assert_eq!(result.unwrap(), JobOutcome::Interrupted);
}

#[cfg(unix)]
#[tokio::test]
async fn game_scores_persist_batch_checkpoints_and_require_complete_output() {
    let checkpoint = json!({"version": 1, "afterId": 500, "upperId": 1000,
        "processed": 50, "matched": 49, "indexed": 1, "complete": false});
    let io = FakeIo::default();
    let incomplete = format!("printf '%s\\n' '[catalog:game-scores] checkpoint {checkpoint}'");
    assert!(
        run_command_with_spec(&io, shell(&incomplete), &[], &GAME_SCORES)
            .await
            .is_err()
    );
    assert_eq!(io.checkpoints.lock().unwrap().len(), 1);
    let mut complete = checkpoint.clone();
    complete["complete"] = json!(true);
    let script = format!(
        "printf '%s\\n' '[catalog:game-scores] checkpoint {checkpoint}' '[catalog:game-scores] checkpoint {complete}'"
    );
    let io = FakeIo::default();
    assert_eq!(
        run_command_with_spec(&io, shell(&script), &[], &GAME_SCORES)
            .await
            .unwrap(),
        JobOutcome::Completed
    );
    assert_eq!(
        io.checkpoints.lock().unwrap().last().unwrap()["complete"],
        true
    );
}
