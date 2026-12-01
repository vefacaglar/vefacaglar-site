import "reflect-metadata";
import * as dotenv from "dotenv";
import * as path from "path";
dotenv.config({ path: path.resolve(__dirname, "../../../../.env"), quiet: true });

import { container } from "../container";
import { RefreshGameScoresHandler } from "../modules/catalog/scores/game-scores.handler";
import type { GameScoresCheckpoint } from "../modules/catalog/scores/game-scores.types";
import { SEARCH_WRITER } from "../shared/search/search.tokens";
import type { ISearchIndexWriter } from "../shared/search/commands/search-writer.interface";

const PREFIX = "[catalog:game-scores] ";

function readCheckpoint(value: string | undefined): GameScoresCheckpoint | null {
  if (!value) return null;
  const checkpoint = JSON.parse(value) as GameScoresCheckpoint;
  if (checkpoint.version !== 1 || typeof checkpoint.complete !== "boolean" || ![checkpoint.afterId, checkpoint.upperId, checkpoint.processed, checkpoint.matched, checkpoint.indexed]
    .every((item) => Number.isSafeInteger(item) && item >= 0) || checkpoint.afterId > checkpoint.upperId ||
    checkpoint.upperId > 2_147_483_647 || checkpoint.matched > checkpoint.processed || checkpoint.indexed > checkpoint.processed) {
    throw new Error("Invalid game scores checkpoint");
  }
  return checkpoint;
}

function save(checkpoint: GameScoresCheckpoint) {
  console.log(`${PREFIX}checkpoint ${JSON.stringify(checkpoint)}`);
}

async function main() {
  if (!container.resolve<ISearchIndexWriter>(SEARCH_WRITER).enabled) throw new Error("Game score refresh requires the configured search writer");
  const handler = container.resolve(RefreshGameScoresHandler);
  let checkpoint = readCheckpoint(process.env.GAME_SCORES_CHECKPOINT) ?? await handler.start();
  save(checkpoint);
  console.log(`${PREFIX}Refreshing existing game scores through IGDB id=${checkpoint.upperId}`);
  while (!checkpoint.complete) {
    let result: Awaited<ReturnType<RefreshGameScoresHandler["handle"]>> | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { result = await handler.handle(checkpoint); break; }
      catch (error) {
        if (attempt === 2) throw error;
        console.log(`${PREFIX}Batch retry ${attempt + 1}; committed cursor=${checkpoint.afterId}`);
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
      }
    }
    checkpoint = result!.checkpoint;
    save(checkpoint);
    console.log(`${PREFIX}processed=${checkpoint.processed} matched=${checkpoint.matched} indexed=${checkpoint.indexed} afterId=${checkpoint.afterId}`);
    if (result!.complete) break;
  }
  console.log(`${PREFIX}Complete; processed=${checkpoint.processed} matched=${checkpoint.matched} indexed=${checkpoint.indexed}`);
  process.exit(0);
}

main().catch(() => {
  // Provider/connection error details can include credentials or request bodies.
  console.error(`${PREFIX}Refresh failed; retry resumes after the last synchronized batch`);
  process.exit(1);
});
