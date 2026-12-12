import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("../../../lib/lang", () => ({ getActiveLanguage: vi.fn(async () => "en") }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../../../lib/httpClient", () => ({ httpClient: { put: vi.fn(), get: vi.fn() } }));
import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { getActiveLanguage } from "../../../lib/lang";
import { httpClient } from "../../../lib/httpClient";
import { setTvPersonalNote, setTvPersonalRating, setTvSaved } from "./preferences.actions";
const preferences = { rating: 8, note: "Note", saved: true, ratingVersion: 3, noteVersion: 2, savedVersion: 1 };
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(cookies).mockResolvedValue({ get: () => ({ value: "owner-token" }) } as never);
  vi.mocked(getActiveLanguage).mockResolvedValue("en");
});
describe("private TV preferences actions", () => {
  it.each([true, false])("sends the desired saved state %s and refreshes profile data", async (saved) => {
    vi.mocked(httpClient.put).mockResolvedValue(Response.json({ ...preferences, saved }));
    await setTvSaved(1, saved, 0);
    expect(httpClient.put).toHaveBeenCalledWith("/api/tv-series/1/preferences/saved", { saved, expectedVersion: 0 }, { headers: { Authorization: "Bearer owner-token" } });
    expect(revalidatePath).toHaveBeenCalledWith("/profile/[username]", "layout");
  });
  it("requires a session and makes no anonymous mutation", async () => {
    vi.mocked(cookies).mockResolvedValue({ get: () => undefined } as never);
    expect((await setTvPersonalRating(1, 8, 0)).error).toMatch(/sign in/i);
    expect(httpClient.put).not.toHaveBeenCalled();
  });
  it("normalizes the note and sends only its own field and version", async () => {
    vi.mocked(httpClient.put).mockResolvedValue(Response.json(preferences));
    expect(await setTvPersonalNote(1, "  Note  ", 1)).toEqual({ preferences });
    expect(httpClient.put).toHaveBeenCalledWith("/api/tv-series/1/preferences/note", { note: "Note", expectedVersion: 1 }, { headers: { Authorization: "Bearer owner-token" } });
  });
  it("explicitly clears a note with null", async () => {
    vi.mocked(httpClient.put).mockResolvedValue(Response.json({ ...preferences, note: null }));
    await setTvPersonalNote(1, " ", 2);
    expect(httpClient.put).toHaveBeenCalledWith(expect.any(String), { note: null, expectedVersion: 2 }, expect.any(Object));
  });
  it("reloads the latest owner values after a conflict", async () => {
    vi.mocked(httpClient.put).mockResolvedValue(new Response("{}", { status: 409 }));
    vi.mocked(httpClient.get).mockResolvedValue(Response.json(preferences));
    const result = await setTvPersonalRating(1, 9, 1);
    expect(result.conflict).toBe(true);
    expect(result.preferences).toEqual(preferences);
    expect(result.error).toBe("Your rating changed in another tab. The current rating is shown.");
    expect(httpClient.get).toHaveBeenCalledWith("/api/tv-series/1/preferences", { headers: { Authorization: "Bearer owner-token" }, cache: "no-store" });
  });
  it("keeps a failed conflict reload distinct from a confirmed saved value", async () => {
    vi.mocked(httpClient.put).mockResolvedValue(new Response("{}", { status: 409 }));
    vi.mocked(httpClient.get).mockResolvedValue(new Response("{}", { status: 503 }));
    const result = await setTvPersonalRating(1, 9, 1);
    expect(result.preferences).toBeUndefined();
    expect(result.conflict).toBeUndefined();
    expect(result.error).toBe("Your rating changed in another tab. The current rating could not be reloaded. Reload the page.");
  });
  it("keeps the draft wording for note conflicts", async () => {
    vi.mocked(httpClient.put).mockResolvedValue(new Response("{}", { status: 409 }));
    vi.mocked(httpClient.get).mockResolvedValue(Response.json(preferences));
    expect((await setTvPersonalNote(1, "x", 1)).error).toContain("Your draft is preserved");
  });
  it("uses draft-free wording for unconfirmed and unreachable rating and list changes", async () => {
    vi.mocked(httpClient.put).mockResolvedValue(new Response("{}", { status: 500 }));
    expect((await setTvPersonalRating(1, 9, 1)).error).toBe("Your change could not be saved. Try again.");
    expect((await setTvSaved(1, true, 1)).error).toBe("Your change could not be saved. Try again.");
    expect((await setTvPersonalNote(1, "x", 1)).error).toContain("Your draft is preserved");
    vi.mocked(httpClient.put).mockRejectedValue(new Error("offline"));
    expect((await setTvPersonalRating(1, 9, 1)).error).toBe("The server could not be reached. Try again.");
    expect((await setTvSaved(1, true, 1)).error).toBe("The server could not be reached. Try again.");
  });
  it("keeps drafts retryable through network failure", async () => {
    vi.mocked(httpClient.put).mockRejectedValue(new Error("offline"));
    expect((await setTvPersonalNote(1, "Draft", 2)).error).toContain("draft is preserved");
  });
  it("localizes errors and names the conflicting field", async () => {
    vi.mocked(getActiveLanguage).mockResolvedValue("tr");
    vi.mocked(httpClient.put).mockResolvedValue(new Response("{}", { status: 409 }));
    vi.mocked(httpClient.get).mockResolvedValue(Response.json(preferences));
    expect((await setTvPersonalRating(1, 9, 1)).error).toBe("Puanın başka bir sekmede değişti. Güncel puan gösteriliyor.");
    expect((await setTvPersonalNote(1, "x".repeat(2001), 0)).error).toContain("2.000");
  });
  it("uses list wording for saved conflicts and keeps the latest state", async () => {
    vi.mocked(getActiveLanguage).mockResolvedValue("en");
    vi.mocked(httpClient.put).mockResolvedValue(new Response("{}", { status: 409 }));
    vi.mocked(httpClient.get).mockResolvedValue(Response.json(preferences));
    const result = await setTvSaved(1, false, 0);
    expect(result.error).toBe("Your list changed in another tab. The button now shows the current state.");
    expect(result.conflict).toBe(true);
    expect(result.preferences).toEqual(preferences);
  });
  it("validates ratings and note limits before sending", async () => {
    expect((await setTvPersonalRating(1, 0, 0)).error).toContain("1 to 10");
    expect((await setTvPersonalNote(1, "x".repeat(2001), 0)).error).toContain("2,000");
    expect(httpClient.put).not.toHaveBeenCalled();
  });
});
