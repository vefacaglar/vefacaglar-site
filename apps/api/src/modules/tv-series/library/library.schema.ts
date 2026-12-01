import { Type, type Static } from "@sinclair/typebox";

export const TvLibraryParamsSchema = Type.Object({ username: Type.String({ minLength: 1 }) });
export const ProfileTvSeriesSchema = Type.Object({
  id: Type.Integer(),
  title: Type.String(),
  premiered: Type.Union([Type.String(), Type.Null()]),
  ended: Type.Union([Type.String(), Type.Null()]),
  status: Type.Union([Type.String(), Type.Null()]),
  rating: Type.Union([Type.Integer({ minimum: 1, maximum: 10 }), Type.Null()]),
  saved: Type.Boolean(),
});
export const TvLibrarySchema = Type.Object({
  user: Type.Object({ username: Type.String(), displayName: Type.String(), isProfilePublic: Type.Boolean() }),
  isOwner: Type.Boolean(),
  summary: Type.Object({
    seriesCount: Type.Integer(), savedSeriesCount: Type.Integer(), ratedSeriesCount: Type.Integer(),
    averageRating: Type.Union([Type.Number(), Type.Null()]),
  }),
  series: Type.Array(ProfileTvSeriesSchema),
});
export type TvLibraryParams = Static<typeof TvLibraryParamsSchema>;
export type ProfileTvSeries = Static<typeof ProfileTvSeriesSchema>;
export type TvLibrary = Static<typeof TvLibrarySchema>;
