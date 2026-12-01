import { inject, injectable } from "tsyringe";
import type { FastifyRequest } from "fastify";
import { PEOPLE_REPOSITORY, type IPeopleRepository } from "../../people/people.repository.interface";
import { movieSearchTokens } from "../../movies/movie-search-tokens";
import type { SearchTvPeopleQuery } from "./search.schema";
@injectable()
export class SearchTvPeopleHandler {
  constructor(@inject(PEOPLE_REPOSITORY) private readonly people: IPeopleRepository) {}
  async handle(request: FastifyRequest<{ Querystring: SearchTvPeopleQuery }>) {
    const q = request.query.q?.trim() ?? "";
    if (!movieSearchTokens(q).length) return { items: [] };
    return { items: await this.people.searchPublicTv(q, request.query.limit ?? 12) };
  }
}
