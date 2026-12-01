import { injectable } from "tsyringe";
import { and, asc, eq, isNotNull, or } from "drizzle-orm";
import { tvSeries, userTvSeriesPreferences } from "@vefacaglar/db";
import { DbProvider } from "../../../db.provider";
import type { ITvLibraryRepository } from "./library.repository.interface";

@injectable()
export class DrizzleTvLibraryRepository implements ITvLibraryRepository {
  constructor(private readonly dbProvider: DbProvider) {}

  async list(userId: string) {
    return this.dbProvider.client.select({
      id: tvSeries.id, title: tvSeries.name, premiered: tvSeries.premiered,
      ended: tvSeries.ended, status: tvSeries.status,
      rating: userTvSeriesPreferences.rating, saved: userTvSeriesPreferences.saved,
    }).from(userTvSeriesPreferences)
      .innerJoin(tvSeries, eq(tvSeries.id, userTvSeriesPreferences.seriesId))
      .where(and(eq(userTvSeriesPreferences.userId, userId), eq(tvSeries.isDeleted, false),
        or(isNotNull(userTvSeriesPreferences.rating), eq(userTvSeriesPreferences.saved, true))))
      .orderBy(asc(tvSeries.name), asc(tvSeries.id));
  }
}
