import type { IgdbGameScores } from "./game-scores.types";

export function parseIgdbGameScores(raw: unknown, ids: number[]): IgdbGameScores[] {
  if (!Array.isArray(raw) || raw.length > ids.length) throw new Error("Invalid IGDB game score response");
  const requested = new Set(ids);
  const seen = new Set<number>();
  return raw.map((row: unknown) => {
    if (!row || typeof row !== "object") throw new Error("Invalid IGDB game score row");
    const value = row as Record<string, unknown>;
    const id = value.id as number;
    if (!requested.has(id) || seen.has(id)) throw new Error("Invalid IGDB game score identity");
    seen.add(id);
    const rating = value.aggregated_rating;
    if (rating != null && (typeof rating !== "number" || !Number.isFinite(rating) || rating < 0 || rating > 100)) {
      throw new Error("Invalid IGDB critic rating");
    }
    const criticCount = count(value.aggregated_rating_count);
    return { igdbId: id, criticScore: rating == null ? null : Math.round(rating as number),
      criticScoreCount: rating == null ? null : criticCount, ratingCount: count(value.total_rating_count) };
  });
}

function count(value: unknown): number | null {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 2_147_483_647) {
    throw new Error("Invalid IGDB rating sample count");
  }
  return value as number;
}
