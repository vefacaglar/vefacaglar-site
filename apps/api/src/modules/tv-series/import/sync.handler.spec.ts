import "reflect-metadata";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { SyncTvSeriesHandler } from "./sync.handler";
import { TvmazeClient, TvmazeError } from "./tvmaze.client";
import type { ITvSourceRepository } from "./tvmaze.types";
function setup() {
  const repository: Record<keyof ITvSourceRepository, any> = {
    state: vi.fn().mockResolvedValue({ nextPage: 0, indexComplete: false, updatesCheckedAt: new Date(), cooldownUntil: null }),
    indexPage: vi.fn(), completeIndex: vi.fn(), updates: vi.fn(), candidates: vi.fn().mockResolvedValue([]), hierarchy: vi.fn(), missing: vi.fn(), failure: vi.fn(), hasMore: vi.fn().mockResolvedValue(false),
  };
  const client = { page: vi.fn().mockResolvedValue(null), hierarchy: vi.fn(), updates: vi.fn().mockResolvedValue([]), cooldown: vi.fn() };
  return { repository, client, handler: new SyncTvSeriesHandler(client as unknown as TvmazeClient, repository) };
}
describe("SyncTvSeriesHandler", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  it("rejects an empty first catalog without advancing durable progress", async () => {
    const { handler, repository } = setup();
    await expect(handler.handle()).rejects.toThrow("tvmaze_empty_catalog");
    expect(repository.completeIndex).not.toHaveBeenCalled();
  });
  it("advances short and empty raw pages and ends only on 404", async () => {
    const { handler, repository, client } = setup();
    client.page.mockResolvedValueOnce([{ id: 1 }]).mockResolvedValueOnce([]).mockResolvedValue(null);
    const result = await handler.handle();
    expect(repository.indexPage).toHaveBeenNthCalledWith(1, 0, [{ id: 1 }], expect.any(Date));
    expect(repository.indexPage).toHaveBeenNthCalledWith(2, 1, [], expect.any(Date));
    expect(repository.completeIndex).toHaveBeenCalledOnce();
    expect(result.pages).toBe(2);
  });
  it("retains failed hierarchy, delays it, and continues other titles", async () => {
    const { handler, repository, client } = setup();
    repository.state.mockResolvedValue({ indexComplete: true, updatesCheckedAt: new Date() });
    repository.candidates.mockResolvedValueOnce([{ seriesId: 1, requestedAt: new Date() }, { seriesId: 2, requestedAt: new Date() }]);
    client.hierarchy.mockRejectedValueOnce(new Error("tvmaze_incomplete_episode_snapshot")).mockResolvedValueOnce({ show: { id: 2 } });
    const result = await handler.handle();
    expect(repository.failure).toHaveBeenCalledOnce();
    expect(repository.hierarchy).toHaveBeenCalledOnce();
    expect(result.failed).toBe(1);
    expect(result.hydrated).toBe(1);
  });
  it("backs off every TVmaze job when an index page keeps failing", async () => {
    const { handler, repository, client } = setup();
    client.page.mockRejectedValueOnce(new TvmazeError("tvmaze_http_500", 500));
    await expect(handler.handle()).rejects.toThrow("tvmaze_http_500");
    expect(client.cooldown).toHaveBeenCalledOnce();
    expect(repository.indexPage).not.toHaveBeenCalled();
  });
  const candidates = (...ids: number[]) => ids.map((seriesId) => ({ seriesId, requestedAt: new Date() }));
  const hydrating = (...ids: number[]) => {
    const fixture = setup();
    fixture.repository.state.mockResolvedValue({ indexComplete: true, updatesCheckedAt: new Date() });
    fixture.repository.candidates.mockResolvedValueOnce(candidates(...ids));
    fixture.repository.hasMore.mockResolvedValue(true);
    return fixture;
  };
  /** Runs timers for in-slice waits and records the outcome without an unhandled rejection. */
  const settle = async (work: Promise<unknown>) => {
    const outcome = work.then((value) => ({ value, error: null }), (error) => ({ value: null, error }));
    await vi.runAllTimersAsync();
    return outcome;
  };
  const cooldown = (ms: number) => new TvmazeError("tvmaze_cooldown_active", null, new Date(Date.now() + ms));
  it("checks source updates once a day before other work", async () => {
    const { handler, repository, client } = hydrating();
    repository.hasMore.mockResolvedValue(false);
    repository.state.mockResolvedValue({ indexComplete: true, updatesCheckedAt: new Date(Date.now() - 21 * 3600_000) });
    client.updates.mockResolvedValue([{ id: 1, updatedAt: new Date() }]);
    expect(await handler.handle()).toMatchObject({ hasMore: false, nextRunAt: null });
    expect(repository.updates).toHaveBeenCalledOnce();
  });
  it("hands remaining work to a successor", async () => {
    const { handler, client } = hydrating(1);
    client.hierarchy.mockResolvedValue({});
    expect(await handler.handle()).toMatchObject({ hydrated: 1, hasMore: true, progressMade: true, deferred: false, nextRunAt: null });
  });
  it("leaves the current title queued when the bounded request budget ends", async () => {
    const { handler, repository, client } = hydrating(1, 2);
    client.hierarchy.mockResolvedValueOnce({}).mockRejectedValueOnce(new TvmazeError("tvmaze_budget_exhausted"));
    expect(await handler.handle()).toMatchObject({ hydrated: 1, hasMore: true });
    expect(repository.failure).not.toHaveBeenCalled();
    expect(repository.missing).not.toHaveBeenCalled();
  });
  it("skips a show that keeps failing and hydrates the others", async () => {
    const { handler, repository, client } = hydrating(1, 2, 3);
    client.hierarchy.mockResolvedValueOnce({}).mockRejectedValueOnce(new TvmazeError("tvmaze_http_500", 500)).mockResolvedValueOnce({});
    const progress = vi.fn();
    expect(await handler.handle(progress)).toMatchObject({ hydrated: 2, failed: 1, hasMore: true, progressMade: true });
    expect(repository.failure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ seriesId: 2 }), "tvmaze_http_500", new Date(Date.now() + 86400_000));
    expect(client.cooldown).not.toHaveBeenCalled();
    expect(progress).toHaveBeenCalledWith("Skipped TVmaze series id=2 error=tvmaze_http_500");
  });
  it("opens the breaker after five consecutive provider failures", async () => {
    const { handler, repository, client } = hydrating(1, 2, 3, 4, 5, 6, 7);
    client.hierarchy.mockResolvedValueOnce({}).mockRejectedValue(new TvmazeError("tvmaze_http_500", 500));
    await expect(handler.handle()).rejects.toThrow("tvmaze_http_500");
    expect(repository.failure).toHaveBeenCalledTimes(5);
    expect(client.cooldown).toHaveBeenCalledOnce();
    expect(repository.candidates).toHaveBeenCalledOnce();
  });
  it("closes the breaker on any successful show", async () => {
    const { handler, client } = hydrating(1, 2, 3, 4, 5, 6, 7, 8, 9);
    client.hierarchy.mockImplementation(async (id: number) => { if (id === 5) return {}; throw new TvmazeError("tvmaze_http_500", 500); });
    expect(await handler.handle()).toMatchObject({ hydrated: 1, failed: 8 });
    expect(client.cooldown).not.toHaveBeenCalled();
  });
  it("fails when slow timeouts end the slice before the breaker can open", async () => {
    const { handler, repository, client } = hydrating(1, 2, 3, 4, 5, 6);
    client.hierarchy.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 48_000));
      throw new TvmazeError("tvmaze_request_failed");
    });
    expect((await settle(handler.handle())).error).toMatchObject({ code: "tvmaze_request_failed" });
    expect(repository.failure.mock.calls.length).toBeLessThan(5);
  });
  it("fails a slice in which ten shows failed and none succeeded", async () => {
    const { handler, client } = hydrating(1, 2, 3, 4, 5, 6, 7, 8, 9, 10);
    client.hierarchy.mockRejectedValue(new Error("tvmaze_incomplete_episode_snapshot"));
    await expect(handler.handle()).rejects.toThrow("tv_slice_only_failed_shows");
  });
  it("waits out a cooldown that ends within the slice and retries the same show", async () => {
    const { handler, repository, client } = hydrating(1, 2);
    client.hierarchy.mockResolvedValueOnce({}).mockRejectedValueOnce(cooldown(60_000)).mockResolvedValue({});
    const progress = vi.fn();
    expect((await settle(handler.handle(progress))).value).toMatchObject({ hydrated: 2, failed: 0, nextRunAt: null });
    expect(repository.failure).not.toHaveBeenCalled();
    expect(progress.mock.calls.filter(([line]) => line.startsWith("Waiting for the TVmaze cooldown"))).toHaveLength(1);
  });
  it("hands off at the end of a cooldown that outlasts the slice", async () => {
    const { handler, repository, client } = hydrating(1, 2);
    const error = cooldown(600_000);
    client.hierarchy.mockResolvedValueOnce({}).mockRejectedValue(error);
    repository.hasMore.mockResolvedValue(false);
    expect(await handler.handle()).toMatchObject({ hydrated: 1, hasMore: true, progressMade: true, deferred: false, nextRunAt: error.retryAt.toISOString() });
    expect(repository.failure).not.toHaveBeenCalled();
    expect(repository.candidates).toHaveBeenCalledOnce();
  });
  it("marks a hand-off as deferred when the very first request meets a long cooldown", async () => {
    const { handler, repository, client } = setup();
    repository.state.mockResolvedValue({ indexComplete: true, updatesCheckedAt: null });
    const error = cooldown(600_000);
    client.updates.mockRejectedValue(error);
    expect(await handler.handle()).toMatchObject({ hasMore: true, progressMade: false, deferred: true, nextRunAt: error.retryAt.toISOString() });
    expect(repository.updates).not.toHaveBeenCalled();
  });
  it("fails when TVmaze itself refuses a slice that made no progress", async () => {
    const { handler, repository, client } = hydrating(1);
    client.hierarchy.mockRejectedValue(new TvmazeError("tvmaze_http_429", 429, new Date(Date.now() + 600_000)));
    await expect(handler.handle()).rejects.toThrow("tvmaze_http_429");
    expect(repository.failure).not.toHaveBeenCalled();
    expect(repository.missing).not.toHaveBeenCalled();
    expect(repository.hierarchy).not.toHaveBeenCalled();
  });
  it("fails instead of ending the chain when nothing could be processed", async () => {
    const { handler, client } = hydrating(1);
    client.hierarchy.mockRejectedValue(new TvmazeError("tvmaze_budget_exhausted"));
    await expect(handler.handle()).rejects.toThrow("tv_slice_made_no_progress");
  });
});
