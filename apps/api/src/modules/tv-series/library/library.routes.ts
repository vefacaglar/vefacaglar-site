import type { FastifyInstance } from "fastify";
import { container } from "../../../container";
import { ErrorResponseSchema } from "../../../shared/error-schema";
import { GetTvLibraryHandler } from "./library.handler";
import { TvLibraryParamsSchema, TvLibrarySchema, type TvLibraryParams } from "./library.schema";

export async function tvLibraryRoutes(app: FastifyInstance) {
  const library = container.resolve(GetTvLibraryHandler);
  app.get<{ Params: TvLibraryParams }>("/users/:username/library", {
    preHandler: app.tryAuth,
    schema: {
      tags: ["TV Series"], description: "A visible profile's rated and saved TV series",
      params: TvLibraryParamsSchema,
      response: { 200: TvLibrarySchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema, 404: ErrorResponseSchema },
    },
    onSend: async (_request, reply, payload) => {
      reply.header("Cache-Control", "private, no-store");
      reply.header("Vary", "Authorization");
      reply.header("Link", '<https://www.tvmaze.com>; rel="author", <https://creativecommons.org/licenses/by-sa/4.0/>; rel="license"');
      return payload;
    },
  }, (request) => library.handle(request));
}
