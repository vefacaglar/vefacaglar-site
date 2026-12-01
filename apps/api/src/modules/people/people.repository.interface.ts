import type { TvPersonSummary } from "../tv-series/people/search.schema";
import type { PersonPage } from "./detail/detail.schema";
export const PEOPLE_REPOSITORY = Symbol("PeopleRepository");
export interface IPeopleRepository {
  searchPublicTv(q: string, limit: number): Promise<TvPersonSummary[]>;
  findPublic(id: string, page: number, limit: number): Promise<Omit<PersonPage, "page" | "limit" | "totalPages"> | null>;
  resolveWikidata(wikidataId: string): Promise<{ id: string } | null>;
}
