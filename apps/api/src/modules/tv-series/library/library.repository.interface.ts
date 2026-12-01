import type { ProfileTvSeries } from "./library.schema";

export const TV_LIBRARY_REPOSITORY = Symbol("TvLibraryRepository");
export interface ITvLibraryRepository {
  list(userId: string): Promise<ProfileTvSeries[]>;
}
