import { inject, injectable } from "tsyringe";
import type { FastifyRequest } from "fastify";

import type { IMoviesRepository } from "../movies.repository.interface";
import { MOVIES_REPOSITORY } from "../movies.tokens";
import { MOVIE_CATALOG_SERVICE, type IMovieCatalogService } from "../search/movie-catalog.service";
import type { ListMoviesQuery, ListMoviesResponse } from "./list.schema";
@injectable()
export class ListMoviesHandler {
  constructor(@inject(MOVIE_CATALOG_SERVICE) private readonly repo: IMovieCatalogService,
    @inject(MOVIES_REPOSITORY) private readonly movies: IMoviesRepository) {}
  async handle(request: FastifyRequest<{ Querystring: ListMoviesQuery }>): Promise<ListMoviesResponse> {
    const page = request.query.page ?? 1;
    const limit = request.query.limit ?? 21;
    const q = request.query.q?.trim() || undefined;
    const { items, total, ranking } = await this.repo.listPublic({ page, limit, q });
    // Enrich the resolved page once, so the search-index and SQL fallback pages get the same card extras.
    const extras = items.length ? await this.movies.findListCardExtras(items.map((item) => item.slug)) : {};
    return {
      items: items.map((item) => ({ ...item, posterImageUrl: null, posterAttribution: null,
        directors: extras[item.slug]?.directors ?? [], genres: extras[item.slug]?.genres ?? [] })),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      ranking,
    };
  }
}
