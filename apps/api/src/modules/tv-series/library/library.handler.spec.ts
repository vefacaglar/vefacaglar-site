import "reflect-metadata";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GetTvLibraryHandler } from "./library.handler";
import type { ITvLibraryRepository } from "./library.repository.interface";
import type { IUsersRepository } from "../../auth/users.repository.interface";

const request = (viewer?: string) => ({ params: { username: "vefa" }, user: viewer ? { id: viewer } : undefined }) as any;
const series = { id: 1, title: "Series", premiered: "2026-01-01", ended: null, status: "Running", rating: 8, saved: true };

describe("GetTvLibraryHandler", () => {
  let users: Record<keyof IUsersRepository, any>;
  let repo: Record<keyof ITvLibraryRepository, any>;
  let user: any;
  beforeEach(() => {
    user = { id: "owner", username: "vefa", displayName: "Vefa", isActive: true, isProfilePublic: true, email: "private@example.com" };
    users = { findByUsername: vi.fn().mockImplementation(async () => user) } as unknown as Record<keyof IUsersRepository, any>;
    repo = { list: vi.fn().mockResolvedValue([]) };
  });

  it("counts saved and rated series independently and averages only ratings", async () => {
    repo.list.mockResolvedValue([series, { ...series, id: 2, rating: 9, saved: false }, { ...series, id: 3, rating: null }]);
    const result = await new GetTvLibraryHandler(users, repo).handle(request());
    expect(result.summary).toEqual({ seriesCount: 3, savedSeriesCount: 2, ratedSeriesCount: 2, averageRating: 8.5 });
    expect(repo.list).toHaveBeenCalledWith("owner");
  });

  it("projects only profile fields even if a repository row contains private data", async () => {
    repo.list.mockResolvedValue([{ ...series, note: "Private note", noteVersion: 5, updatedAt: "private-timestamp" }]);
    const result = await new GetTvLibraryHandler(users, repo).handle(request());
    expect(result.series).toEqual([series]);
    expect(result.user).toEqual({ username: "vefa", displayName: "Vefa", isProfilePublic: true });
    expect(JSON.stringify(result)).not.toMatch(/Private note|private-timestamp|private@example|noteVersion/);
  });

  it.each([[undefined, 401], ["other", 403]])("withholds private libraries from %s", async (viewer, statusCode) => {
    user.isProfilePublic = false;
    await expect(new GetTvLibraryHandler(users, repo).handle(request(viewer as string | undefined))).rejects.toMatchObject({ statusCode });
    expect(repo.list).not.toHaveBeenCalled();
  });

  it("allows the owner to view a private library", async () => {
    user.isProfilePublic = false;
    expect((await new GetTvLibraryHandler(users, repo).handle(request("owner"))).isOwner).toBe(true);
  });

  it.each([null, { isActive: false }])("hides missing and inactive accounts", async (value) => {
    user = value;
    await expect(new GetTvLibraryHandler(users, repo).handle(request("owner"))).rejects.toMatchObject({ statusCode: 404 });
    expect(repo.list).not.toHaveBeenCalled();
  });

  it("returns no average for an empty or saved-only library", async () => {
    expect((await new GetTvLibraryHandler(users, repo).handle(request())).summary.averageRating).toBeNull();
    repo.list.mockResolvedValue([{ ...series, rating: null }]);
    expect((await new GetTvLibraryHandler(users, repo).handle(request())).summary).toMatchObject({ savedSeriesCount: 1, ratedSeriesCount: 0, averageRating: null });
  });
});
