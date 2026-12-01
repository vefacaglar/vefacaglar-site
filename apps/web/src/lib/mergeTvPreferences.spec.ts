import { describe, expect, it } from "vitest";
import { mergeTvPreferences } from "./mergeTvPreferences";

describe("mergeTvPreferences", () => {
  it("merges independently versioned writes arriving in reverse order", () => {
    const current = { rating: 9, note: "Old", saved: true, ratingVersion: 3, noteVersion: 1, savedVersion: 2 };
    const response = { rating: 8, note: "Latest", saved: false, ratingVersion: 2, noteVersion: 2, savedVersion: 1 };
    expect(mergeTvPreferences(current, response)).toEqual({ ...current, note: "Latest", noteVersion: 2 });
  });
  it("retains cleared and unsaved fields when an older snapshot arrives", () => {
    const current = { rating: null, note: null, saved: false, ratingVersion: 4, noteVersion: 4, savedVersion: 4 };
    const stale = { rating: 8, note: "Private", saved: true, ratingVersion: 3, noteVersion: 3, savedVersion: 3 };
    expect(mergeTvPreferences(current, stale)).toEqual(current);
  });
});
