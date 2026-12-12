import type { MovieRanking } from "./popularity/popularity.types";
import type { MovieCard, MovieGenre } from "./list/list.schema";
import type { MovieDetail } from "./detail/detail.schema";
import type { EntityLabels, NormalizedMovie } from "./import/movie-source.types";
import type { MoviePersonFilm } from "./people/detail/detail.schema";
import type { MovieSearchState } from "./search/movie-search.types";
import type { MoviePersonSummary } from "./people/search/search.schema";
export type MoviePersonResult = {
  person: { wikidataId: string; name: string | null };
  /** Every public film of the person, newest release year first, unknown years last, then by title. */
  items: MoviePersonFilm[];
  total: number;
};
export type MovieCandidate = { id: string; wikidataId: string; sourceRevision: number | null };
export type MovieSourceState = { discoveryComplete: boolean; discoveryCycle: number; discoveryStrategy: string | null;
  nextDiscoveryAt: Date | null; cooldownUntil: Date | null; artworkCooldownUntil: Date | null; wikipediaArtworkCooldownUntil: Date | null; failureCount: number; refreshCursor: string | null; lastSuccessAt: Date | null };
export interface IMoviesRepository {
  ensureSourceAndSeeds(): Promise<{ inserted: number; state: MovieSourceState }>;
  sourceState(): Promise<MovieSourceState>;
  saveSourceState(patch: Partial<MovieSourceState>): Promise<void>;
  insertDiscovered(qids: string[]): Promise<number>;
  hydrationCandidates(limit: number, now: Date): Promise<MovieCandidate[]>;
  refreshCandidates(afterId: string | null, limit: number, before: Date, now: Date): Promise<MovieCandidate[]>;
  recognitionCandidates(limit: number, now: Date): Promise<MovieCandidate[]>;
  persistMovie(movie: NormalizedMovie, now: Date): Promise<"updated" | "unchanged" | "imdb_conflict">;
  markEntityFailure(qid: string, code: string, now: Date): Promise<void>;
  findLabels(qids: string[]): Promise<Record<string, { name: string | null; checkedAt: Date }>>;
  labelRefreshCandidates(limit: number, before: Date): Promise<string[]>;
  writeLabels(labels: EntityLabels, now: Date): Promise<void>;
  hasPendingWork(now: Date): Promise<boolean>;
  listPublic(filter: { page: number; limit: number; q?: string }): Promise<{ items: MovieCard[]; total: number; ranking: MovieRanking }>;
  findPublicPersonHeader(wikidataId: string): Promise<{ id: string; wikidataId: string; name: string | null } | null>;
  hydrateCatalogPage(ids: string[]): Promise<{ items: MovieCard[]; state: MovieSearchState | null }>;
  findPublicBySlug(slug: string): Promise<MovieDetail | null>;
  findPublicPerson(wikidataId: string): Promise<MoviePersonResult | null>;
  /** Named people with at least one non-deprecated credit on a public film, most credited first. */
  searchPublicPeople(q: string, limit: number): Promise<MoviePersonSummary[]>;
  /** Summaries for indexed person UUIDs, in the given order; people no longer public are omitted. */
  hydratePublicPeople(ids: string[]): Promise<MoviePersonSummary[]>;
  /** One non-deprecated director name per public film slug, preferred rank first. */
  findDirectorNames(slugs: string[]): Promise<Record<string, string>>;
  /** List-card extras per public film slug, in two batched queries: up to two distinct director names
   * (preferred rank first, then name) and named genres by name. Slugs without any are omitted. */
  findListCardExtras(slugs: string[]): Promise<Record<string, MovieListCardExtras>>;
}
export type MovieListCardExtras = { directors: string[]; genres: MovieGenre[] };
