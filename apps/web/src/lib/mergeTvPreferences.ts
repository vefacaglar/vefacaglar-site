import type { TvPreferences } from "./tvPreferences";

/** Concurrent writes return snapshots. Keep the newest version of each independent field. */
export function mergeTvPreferences(current: TvPreferences, incoming: TvPreferences): TvPreferences {
  return {
    rating: incoming.ratingVersion > current.ratingVersion ? incoming.rating : current.rating,
    ratingVersion: Math.max(current.ratingVersion, incoming.ratingVersion),
    note: incoming.noteVersion > current.noteVersion ? incoming.note : current.note,
    noteVersion: Math.max(current.noteVersion, incoming.noteVersion),
    saved: incoming.savedVersion > current.savedVersion ? incoming.saved : current.saved,
    savedVersion: Math.max(current.savedVersion, incoming.savedVersion),
  };
}
