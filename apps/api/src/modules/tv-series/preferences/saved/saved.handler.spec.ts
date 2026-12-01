import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import { SetTvSavedHandler } from "./saved.handler";
import type { ITvPreferencesRepository } from "../preferences.repository.interface";

const request = (saved: unknown) => ({ params: { id: 1 }, user: { id: "owner" }, body: { saved, expectedVersion: 3, userId: "other" } }) as any;
describe("saved TV series", () => {
  it.each([true, false])("sets %s using the owner and save-field version", async (saved) => {
    const preferences = { rating: 8, note: "Private", saved, ratingVersion: 1, noteVersion: 2, savedVersion: 4 };
    const repo = { setSaved: vi.fn().mockResolvedValue({ kind: "saved", preferences }) } as unknown as Record<keyof ITvPreferencesRepository, any>;
    expect(await new SetTvSavedHandler(repo).handle(request(saved))).toEqual(preferences);
    expect(repo.setSaved).toHaveBeenCalledWith("owner", 1, saved, 3);
  });
  it.each([0, "false", null, undefined])("rejects %s without changing preferences", async (saved) => {
    const repo = { setSaved: vi.fn() } as unknown as Record<keyof ITvPreferencesRepository, any>;
    await expect(new SetTvSavedHandler(repo).handle(request(saved))).rejects.toMatchObject({ statusCode: 400 });
    expect(repo.setSaved).not.toHaveBeenCalled();
  });
  it.each([["missing", 404], ["conflict", 409]])("maps %s to %s", async (kind, statusCode) => {
    const repo = { setSaved: vi.fn().mockResolvedValue({ kind }) } as unknown as Record<keyof ITvPreferencesRepository, any>;
    await expect(new SetTvSavedHandler(repo).handle(request(true))).rejects.toMatchObject({ statusCode });
  });
});
