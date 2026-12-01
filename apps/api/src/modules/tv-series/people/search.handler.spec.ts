import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import { SearchTvPeopleHandler } from "./search.handler";
import type { IPeopleRepository } from "../../people/people.repository.interface";
describe("TV people name search", () => {
  it("returns cast and crew through the canonical local person repository", async () => {
    const items = [{ id: "canonical", name: "Example Writer", roles: ["Writer", "Executive Producer"] }];
    const repo = { searchPublicTv: vi.fn().mockResolvedValue(items) } as unknown as Record<keyof IPeopleRepository, any>;
    expect(await new SearchTvPeopleHandler(repo).handle({ query: { q: " Example Writer " } } as any)).toEqual({ items });
    expect(repo.searchPublicTv).toHaveBeenCalledWith("Example Writer",12);
  });
  it.each([undefined,"  ","?!"])("does not list all people for empty input %j", async (q) => {
    const repo = { searchPublicTv: vi.fn() } as unknown as Record<keyof IPeopleRepository, any>;
    expect(await new SearchTvPeopleHandler(repo).handle({ query: { q } } as any)).toEqual({ items: [] });
    expect(repo.searchPublicTv).not.toHaveBeenCalled();
  });
});
