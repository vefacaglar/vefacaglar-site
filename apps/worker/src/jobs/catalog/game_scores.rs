//! Refreshes existing IGDB game scores with same-job batch checkpoints.

use std::path::Path;

use anyhow::Result;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::process::Command;

use crate::context::JobContext;
use crate::handler::{JobHandler, JobOutcome, PermanentError};

pub const JOB_TYPE: &str = "catalog.games.scores.refresh";
pub const PREFIX: &str = "[catalog:game-scores] ";
const SCRIPT: &str = "/app/apps/api/dist/scripts/refresh-game-scores.js";

pub struct GameScoresHandler;

#[async_trait]
impl JobHandler for GameScoresHandler {
    fn job_type(&self) -> &'static str {
        JOB_TYPE
    }

    fn concurrency_key(&self, _: &Value) -> Option<String> {
        Some(super::CONCURRENCY_KEY.into())
    }

    async fn run(&self, ctx: &JobContext) -> Result<JobOutcome> {
        validate_payload(ctx.payload())?;
        for key in [
            "DATABASE_URL",
            "IGDB_CLIENT_ID",
            "IGDB_CLIENT_SECRET",
            "MEILISEARCH_URL",
            "MEILISEARCH_API_KEY",
        ] {
            if std::env::var(key).unwrap_or_default().trim().is_empty() {
                return Err(PermanentError::err(format!(
                    "{key} is required for game score refresh"
                )));
            }
        }
        if !Path::new(SCRIPT).is_file() {
            return Err(PermanentError::err(
                "The compiled game score CLI is missing; deploy the current worker image",
            ));
        }
        let checkpoint = ctx
            .checkpoint()
            .map(|value| value.to_string())
            .unwrap_or_default();
        if !checkpoint.is_empty() {
            decode_checkpoint(&checkpoint)?;
        }
        let secrets = [
            "DATABASE_URL",
            "IGDB_CLIENT_ID",
            "IGDB_CLIENT_SECRET",
            "MEILISEARCH_API_KEY",
        ]
        .into_iter()
        .filter_map(|key| std::env::var(key).ok())
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>();
        let mut command = Command::new("/usr/local/bin/node");
        command
            .arg("--enable-source-maps")
            .arg(SCRIPT)
            .env("GAME_SCORES_CHECKPOINT", checkpoint)
            .env("IGDB_REQUEST_INTERVAL_MS", "1000")
            .current_dir("/app");
        super::run_command_with_spec(ctx, command, &secrets, &super::GAME_SCORES).await
    }
}

fn validate_payload(payload: &Value) -> Result<()> {
    if payload.as_object().is_none_or(|object| !object.is_empty()) {
        return Err(PermanentError::err(
            "catalog.games.scores.refresh expects an empty payload",
        ));
    }
    Ok(())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Checkpoint {
    version: u8,
    after_id: u32,
    upper_id: u32,
    processed: u64,
    matched: u64,
    indexed: u64,
    complete: bool,
}

fn decode_checkpoint(raw: &str) -> Result<Checkpoint> {
    let checkpoint: Checkpoint = serde_json::from_str(raw)?;
    if checkpoint.version != 1
        || checkpoint.after_id > checkpoint.upper_id
        || checkpoint.upper_id > i32::MAX as u32
        || checkpoint.matched > checkpoint.processed
        || checkpoint.processed > 9_007_199_254_740_991
        || checkpoint.indexed > checkpoint.processed
    {
        anyhow::bail!("Invalid game scores checkpoint");
    }
    Ok(checkpoint)
}

pub(super) fn parse_checkpoint(line: &str) -> Result<Option<super::CliCheckpoint>> {
    let Some(raw) = line.strip_prefix("[catalog:game-scores] checkpoint ") else {
        return Ok(None);
    };
    let checkpoint = decode_checkpoint(raw)?;
    Ok(Some(super::CliCheckpoint {
        processed: checkpoint.processed,
        complete: checkpoint.complete,
        value: serde_json::to_value(checkpoint)?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn scores_share_the_index_lock_and_use_fixed_payloads() {
        assert_eq!(
            GameScoresHandler.concurrency_key(&json!({})),
            Some("search.index".into())
        );
        assert!(validate_payload(&json!({})).is_ok());
        assert!(validate_payload(&json!({"afterId": 2})).is_err());
    }

    #[test]
    fn checkpoints_reject_unknown_versions_and_impossible_cursors() {
        let checkpoint = json!({"version": 1, "afterId": 500, "upperId": 1000, "processed": 50, "matched": 49, "indexed": 1, "complete": false});
        let parsed = parse_checkpoint(&format!("{PREFIX}checkpoint {checkpoint}"))
            .unwrap()
            .unwrap();
        assert_eq!(parsed.processed, 50);
        assert!(!parsed.complete);
        assert!(parse_checkpoint("uncontrolled output").unwrap().is_none());
        for (key, value) in [
            ("version", json!(2)),
            ("afterId", json!(1001)),
            ("matched", json!(51)),
            ("indexed", json!(51)),
        ] {
            let mut invalid = checkpoint.clone();
            invalid[key] = value;
            assert!(decode_checkpoint(&invalid.to_string()).is_err());
        }
    }
}
