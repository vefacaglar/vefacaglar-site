import { randomUUID } from "crypto";
import { injectable } from "tsyringe";
import { and, asc, gt, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { games } from "@vefacaglar/db";
import { DbProvider } from "../../../db.provider";
import type { GameScoresCandidate, GameScoresPending, IGameScoresRepository, IgdbGameScores } from "./game-scores.types";

@injectable()
export class DrizzleGameScoresRepository implements IGameScoresRepository {
  constructor(private readonly dbProvider: DbProvider) {}

  async upperBound(): Promise<number> {
    const [row] = await this.dbProvider.client.select({ id: sql<number>`coalesce(max(${games.igdbId}), 0)::int` }).from(games);
    return row.id;
  }

  async listBatch(afterId: number, upperId: number): Promise<GameScoresCandidate[]> {
    const rows = await this.dbProvider.client.select({ id: games.id, igdbId: games.igdbId }).from(games)
      .where(and(isNotNull(games.igdbId), gt(games.igdbId, afterId), lte(games.igdbId, upperId)))
      .orderBy(asc(games.igdbId)).limit(500);
    return rows.map((row) => ({ id: row.id, igdbId: row.igdbId! }));
  }

  async publish(candidates: GameScoresCandidate[], scores: IgdbGameScores[]): Promise<GameScoresPending[]> {
    const candidatesByIgdbId = new Map(candidates.map((row) => [row.igdbId, row.id]));
    return this.dbProvider.transaction(async () => {
      if (scores.length) {
        const token = randomUUID();
        const values = sql.join(scores.map((source) => sql`(${candidatesByIgdbId.get(source.igdbId)}::uuid,
          ${source.igdbId}::integer, ${source.criticScore}::integer, ${source.criticScoreCount}::integer,
          ${source.ratingCount}::integer)`), sql`, `);
        // Unchanged and omitted provider rows receive no writes. Critic changes
        // mark search publication pending atomically; the unindexed total rating
        // count can refresh without creating a search task.
        await this.dbProvider.client.execute(sql`
          update ${games}
          set critic_score = v.score, critic_score_count = v.count, igdb_rating_count = v.rating_count,
              igdb_scores_index_token = case when ${games.criticScore} is distinct from v.score
                or ${games.criticScoreCount} is distinct from v.count then ${token}::uuid
                else ${games.igdbScoresIndexToken} end
          from (values ${values}) as v(id, igdb_id, score, count, rating_count)
          where ${games.id} = v.id and ${games.igdbId} = v.igdb_id
            and (${games.criticScore} is distinct from v.score or ${games.criticScoreCount} is distinct from v.count
              or ${games.igdbRatingCount} is distinct from v.rating_count)
        `);
      }
      // Include pending rows left by any earlier cancelled/failed job, even if
      // this fetch now returns unchanged scores or omits the provider record.
      const pending = await this.dbProvider.client.select({ id: games.id, token: games.igdbScoresIndexToken }).from(games)
        .where(and(inArray(games.id, candidates.map((row) => row.id)), isNotNull(games.igdbScoresIndexToken)));
      return pending.map((row) => ({ id: row.id, token: row.token! }));
    });
  }

  async markIndexed(rows: GameScoresPending[]): Promise<void> {
    if (!rows.length) return;
    const values = sql.join(rows.map((row) => sql`(${row.id}::uuid, ${row.token}::uuid)`), sql`, `);
    // A newer score write gets a different token and remains pending.
    await this.dbProvider.client.execute(sql`
      update ${games} set igdb_scores_index_token = null
      from (values ${values}) as v(id, token)
      where ${games.id} = v.id and ${games.igdbScoresIndexToken} = v.token
    `);
  }
}
