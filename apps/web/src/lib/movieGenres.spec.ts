import { describe, expect, it } from "vitest";
import { formatMovieGenre, movieCardGenres } from "./movieGenres";

describe("movie genre display", () => {
  it("strips a trailing film suffix and capitalizes", () => {
    expect(formatMovieGenre("action film")).toBe("Action");
    expect(formatMovieGenre("science fiction film")).toBe("Science fiction");
    expect(formatMovieGenre("drama")).toBe("Drama");
  });
  it("keeps names that are only the suffix word and drops empty ones", () => {
    expect(formatMovieGenre("film")).toBe("Film");
    expect(formatMovieGenre("  ")).toBe("");
  });
  it("limits and de-duplicates genres in order", () => {
    const genres = ["action film", "action", "comedy film", "drama film", "thriller film"].map((name) => ({ name }));
    expect(movieCardGenres(genres)).toEqual(["Action", "Comedy", "Drama"]);
    expect(movieCardGenres(undefined)).toEqual([]);
  });
});
