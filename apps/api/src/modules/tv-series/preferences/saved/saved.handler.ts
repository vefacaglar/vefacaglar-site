import { inject, injectable } from "tsyringe";
import type { FastifyRequest } from "fastify";
import { BadRequestError, ConflictError, NotFoundError } from "../../../../shared/http-errors";
import { TV_PREFERENCES_REPOSITORY, type ITvPreferencesRepository } from "../preferences.repository.interface";
import type { TvPreferenceParams, TvPreferences, TvSavedBody } from "../preferences.schema";

@injectable()
export class SetTvSavedHandler {
  constructor(@inject(TV_PREFERENCES_REPOSITORY) private readonly repo: ITvPreferencesRepository) {}

  async handle(request: FastifyRequest<{ Params: TvPreferenceParams; Body: TvSavedBody }>): Promise<TvPreferences> {
    const { saved, expectedVersion } = request.body;
    if (typeof saved !== "boolean") throw new BadRequestError("err_tv_saved");
    const result = await this.repo.setSaved(request.user!.id, request.params.id, saved, expectedVersion);
    if (result.kind === "missing") throw new NotFoundError("err_tv_series_not_found");
    if (result.kind === "conflict") throw new ConflictError("err_tv_preferences_changed");
    return result.preferences;
  }
}
