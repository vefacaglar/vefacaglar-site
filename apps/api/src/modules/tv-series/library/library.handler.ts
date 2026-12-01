import { inject, injectable } from "tsyringe";
import type { FastifyRequest } from "fastify";
import { ForbiddenError, NotFoundError, UnauthorizedError } from "../../../shared/http-errors";
import { USERS_REPOSITORY } from "../../auth/auth.tokens";
import type { IUsersRepository } from "../../auth/users.repository.interface";
import { TV_LIBRARY_REPOSITORY, type ITvLibraryRepository } from "./library.repository.interface";
import type { TvLibrary, TvLibraryParams } from "./library.schema";

@injectable()
export class GetTvLibraryHandler {
  constructor(@inject(USERS_REPOSITORY) private readonly users: IUsersRepository,
    @inject(TV_LIBRARY_REPOSITORY) private readonly repo: ITvLibraryRepository) {}

  async handle(request: FastifyRequest<{ Params: TvLibraryParams }>): Promise<TvLibrary> {
    const user = await this.users.findByUsername(request.params.username);
    if (!user || !user.isActive) throw new NotFoundError("err_profile_not_found");
    const viewerId = request.user?.id;
    const isOwner = viewerId === user.id;
    if (!user.isProfilePublic && !isOwner) {
      throw viewerId ? new ForbiddenError("err_profile_private") : new UnauthorizedError("err_profile_private");
    }
    const rows = await this.repo.list(user.id);
    // Keep the response independent of private preference fields and timestamps.
    const series = rows.map(({ id, title, premiered, ended, status, rating, saved }) => ({
      id, title, premiered, ended, status, rating, saved,
    }));
    const ratings = series.flatMap((item) => item.rating === null ? [] : [item.rating]);
    return {
      user: { username: user.username, displayName: user.displayName, isProfilePublic: user.isProfilePublic },
      isOwner,
      summary: {
        seriesCount: series.length,
        savedSeriesCount: series.filter((item) => item.saved).length,
        ratedSeriesCount: ratings.length,
        averageRating: ratings.length ? Math.round(ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length * 10) / 10 : null,
      },
      series,
    };
  }
}
