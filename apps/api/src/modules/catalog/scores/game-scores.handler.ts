import { inject, injectable } from "tsyringe";
import { IGDB_CLIENT } from "../import/import.tokens";
import type { IIgdbClient } from "../import/import.types";
import { EVENT_BUS } from "../../../shared/events/events.tokens";
import type { IEventBus } from "../../../shared/events/event-bus";
import { gamesImported } from "../catalog.events";
import { GAME_SCORES_REPOSITORY, type IGameScoresRepository, type GameScoresCheckpoint } from "./game-scores.types";

@injectable()
export class RefreshGameScoresHandler {
  constructor(
    @inject(GAME_SCORES_REPOSITORY) private readonly repository: IGameScoresRepository,
    @inject(IGDB_CLIENT) private readonly igdb: IIgdbClient,
    @inject(EVENT_BUS) private readonly events: IEventBus,
  ) {}

  async start(): Promise<GameScoresCheckpoint> {
    return { version: 1, afterId: 0, upperId: await this.repository.upperBound(), processed: 0, matched: 0, indexed: 0, complete: false };
  }

  async handle(checkpoint: GameScoresCheckpoint): Promise<{ checkpoint: GameScoresCheckpoint; complete: boolean }> {
    const candidates = await this.repository.listBatch(checkpoint.afterId, checkpoint.upperId);
    if (!candidates.length) return { checkpoint: { ...checkpoint, complete: true }, complete: true };
    const scores = await this.igdb.listGameScores(candidates.map((candidate) => candidate.igdbId));
    const pending = await this.repository.publish(candidates, scores);
    if (pending.length) {
      await this.events.publish(gamesImported(pending.map((row) => row.id), {
        developer: [], publisher: [], genre: [], platform: [], theme: [],
      }, true), { throwOnError: true });
      await this.repository.markIndexed(pending);
    }
    return {
      checkpoint: { ...checkpoint, afterId: candidates[candidates.length - 1].igdbId,
        processed: checkpoint.processed + candidates.length, matched: checkpoint.matched + scores.length, indexed: checkpoint.indexed + pending.length, complete: candidates.length < 500 },
      complete: candidates.length < 500,
    };
  }
}
