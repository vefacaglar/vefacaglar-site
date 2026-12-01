export const GAME_SCORES_REPOSITORY = Symbol("GameScoresRepository");

export type IgdbGameScores = {
  igdbId: number;
  criticScore: number | null;
  criticScoreCount: number | null;
  ratingCount: number | null;
};

export type GameScoresCandidate = { id: string; igdbId: number };
export type GameScoresPending = { id: string; token: string };

export interface IGameScoresRepository {
  upperBound(): Promise<number>;
  listBatch(afterId: number, upperId: number): Promise<GameScoresCandidate[]>;
  publish(candidates: GameScoresCandidate[], scores: IgdbGameScores[]): Promise<GameScoresPending[]>;
  markIndexed(rows: GameScoresPending[]): Promise<void>;
}

export type GameScoresCheckpoint = {
  version: 1;
  afterId: number;
  upperId: number;
  processed: number;
  matched: number;
  indexed: number;
  complete: boolean;
};
