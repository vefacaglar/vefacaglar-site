import { describe, expect, it } from "vitest";
import { parseTvSuggestions } from "./tvSearch";
const id = "00000000-0000-4000-8000-000000000001";
describe("TV name search suggestions", () => {
  it("links TV-only crew to the canonical profile and titles to their series", () => {
    expect(parseTvSuggestions({ people: [{ id, name: "Example Writer", roles: ["Writer", "Executive Producer"] }],
      items: [{ id: 1, title: "Example", premiered: "2026-01-01" }] })).toEqual([
      { key: `p:${id}`, href: `/explore/people/${id}`, title: "Example Writer", detail: "Writer · Executive Producer" },
      { key: "s:1", href: "/explore/tv-series/1", title: "Example", detail: "2026" },
    ]);
  });
  it("retains legacy title-only responses and rejects malformed person links and labels", () => {
    expect(parseTvSuggestions({ items: [{ id: 2, title: "Series", premiered: null }],
      people: [{ id: "https://other.example", name: "Wrong", roles: [] }, { id, name: "Wrong", roles: [null] }] }))
      .toEqual([{ key: "s:2", href: "/explore/tv-series/2", title: "Series", detail: "" }]);
    expect(parseTvSuggestions(null)).toEqual([]);
  });
});
