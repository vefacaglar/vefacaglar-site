import { Type, type Static } from "@sinclair/typebox";
export const SearchTvPeopleQuerySchema = Type.Object({
  q: Type.Optional(Type.String({ maxLength: 140 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 24 })),
});
export const TvPersonSummarySchema = Type.Object({ id: Type.String(), name: Type.String(), roles: Type.Array(Type.String()) });
export const SearchTvPeopleResponseSchema = Type.Object({ items: Type.Array(TvPersonSummarySchema) });
export type SearchTvPeopleQuery = Static<typeof SearchTvPeopleQuerySchema>;
export type TvPersonSummary = Static<typeof TvPersonSummarySchema>;
