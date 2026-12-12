import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import { ListMoviesHandler } from "./list.handler";
import type { IMovieCatalogService } from "../search/movie-catalog.service";
import type { IMoviesRepository } from "../movies.repository.interface";

const storedCard = {
  slug: "the-godfather-q47703",
  title: "The Godfather",
  releaseDate: null,
  releaseYear: 1972,
  runtimeMinutes: 175,
  posterImageUrl: "https://upload.wikimedia.org/wikipedia/commons/poster.jpg",
  posterAttribution: {
    provider: "commons" as const,
    rightsKind: "reusable" as const,
    sourceUrl: "https://commons.wikimedia.org/wiki/File:Poster.jpg",
    artist: "Studio",
    license: "Public domain",
    licenseUrl: null,
  },
};
const plainCard = { slug: "obscure-q1", title: "Obscure", releaseDate: null, releaseYear: null, runtimeMinutes: null, posterImageUrl: null, posterAttribution: null };

function setup(listResult: unknown, extras: Record<string, unknown> = {}) {
  const catalog = { listPublic: vi.fn().mockResolvedValue(listResult), findPublicPerson: vi.fn() } as Record<keyof IMovieCatalogService, any>;
  const movies = { findListCardExtras: vi.fn().mockResolvedValue(extras) } as unknown as Record<keyof IMoviesRepository, any>;
  return { catalog, movies, handler: new ListMoviesHandler(catalog, movies) };
}

describe("public movie list handler", () => {
  it("defaults to 21, suppresses stored poster URLs and attributions, adds directors and genres, and returns page totals", async () => {
    const ranking = { mode: "wikipedia_interest", sourceDate: "2026-11-04", sourceUrl: "https://wikimedia.org/", isFresh: true };
    const genres = [{ name: "crime film", slug: "genre-q959790" }, { name: "drama film", slug: "genre-q130232" }];
    const { catalog, movies, handler } = setup({ items: [storedCard, plainCard], total: 22, ranking },
      { [storedCard.slug]: { directors: ["Francis Ford Coppola"], genres } });
    const result = await handler.handle({ query: { q: " Godfather " } } as any);
    expect(catalog.listPublic).toHaveBeenCalledWith({ page: 1, limit: 21, q: "Godfather" });
    expect(movies.findListCardExtras).toHaveBeenCalledTimes(1);
    expect(movies.findListCardExtras).toHaveBeenCalledWith([storedCard.slug, plainCard.slug]);
    expect(result).toEqual({
      items: [
        { ...storedCard, posterImageUrl: null, posterAttribution: null, directors: ["Francis Ford Coppola"], genres },
        { ...plainCard, directors: [], genres: [] },
      ],
      total: 22,
      page: 1,
      limit: 21,
      totalPages: 2,
      ranking,
    });
    expect(JSON.stringify(result.items)).not.toContain("wikimedia.org");
  });

  it("keeps a snapshot descriptor on an empty or out-of-range page without querying card extras", async () => {
    const ranking = { mode: "alphabetical", sourceDate: null, sourceUrl: null, isFresh: false };
    const { movies, handler } = setup({ items: [], total: 22, ranking });
    expect(await handler.handle({ query: { page: 9 } } as any)).toEqual({ items: [], total: 22, ranking, page: 9, limit: 21, totalPages: 2 });
    expect(movies.findListCardExtras).not.toHaveBeenCalled();
  });
});
