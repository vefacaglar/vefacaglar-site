import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import { RefreshGameScoresHandler } from "./game-scores.handler";
import { parseIgdbGameScores } from "./igdb-game-scores";
import type { IGameScoresRepository, GameScoresCheckpoint } from "./game-scores.types";
import type { IIgdbClient } from "../import/import.types";

const checkpoint: GameScoresCheckpoint = { version: 1, afterId: 100, upperId: 50000,
  processed: 5, matched: 5, indexed: 0, complete: false };

function setup() {
  const repository = { upperBound: vi.fn().mockResolvedValue(50000), listBatch: vi.fn().mockResolvedValue([{ id: "old-game", igdbId: 52189 }]),
    publish: vi.fn().mockResolvedValue([{ id: "old-game", token: "pending-token" }]), markIndexed: vi.fn().mockResolvedValue(undefined) } satisfies Record<keyof IGameScoresRepository, any>;
  const igdb = { listGameScores: vi.fn().mockResolvedValue([{ igdbId: 52189, criticScore: 97, criticScoreCount: 3, ratingCount: 310 }]) } as unknown as Record<keyof IIgdbClient, any>;
  const events = { publish: vi.fn().mockResolvedValue([{ id: "old-game", token: "pending-token" }]), markIndexed: vi.fn().mockResolvedValue(undefined), subscribe: vi.fn() };
  return { repository, igdb, events, handler: new RefreshGameScoresHandler(repository, igdb, events) };
}

describe("RefreshGameScoresHandler", () => {
  it("starts a fresh finite catalog pass independently of the discovery cursor", async () => {
    const { handler } = setup();
    expect(await handler.start()).toMatchObject({ afterId: 0, upperId: 50000, processed: 0, matched: 0, complete: false });
  });

  it("refreshes an existing game's source-owned scores and synchronizes search before advancing", async () => {
    const { handler, repository, igdb, events } = setup();
    const result = await handler.handle({ ...checkpoint, upperId: 60000 });
    expect(repository.listBatch).toHaveBeenCalledWith(100, 60000);
    expect(igdb.listGameScores).toHaveBeenCalledWith([52189]);
    expect(repository.publish).toHaveBeenCalledWith([{ id: "old-game", igdbId: 52189 }],
      [{ igdbId: 52189, criticScore: 97, criticScoreCount: 3, ratingCount: 310 }]);
    expect(events.publish).toHaveBeenCalledWith(expect.objectContaining({ gameIds: ["old-game"], requireSearchSync: true }), { throwOnError: true });
    expect(result.checkpoint).toMatchObject({ afterId: 52189, processed: 6, matched: 6, indexed: 1, complete: true });
    expect(repository.markIndexed).toHaveBeenCalledWith([{ id: "old-game", token: "pending-token" }]);
  });

  it("keeps omitted provider identities distinct from an authoritative empty score", async () => {
    const { handler, repository, igdb } = setup();
    igdb.listGameScores.mockResolvedValue([]);
    const result = await handler.handle(checkpoint);
    expect(repository.publish).toHaveBeenCalledWith(expect.any(Array), []);
    expect(result.checkpoint).toMatchObject({ processed: 6, matched: 5 });
  });

  it("replays the same batch after a search failure even when database scores already match", async () => {
    const { handler, repository, events } = setup();
    events.publish.mockRejectedValueOnce(new Error("search unavailable"));
    await expect(handler.handle(checkpoint)).rejects.toThrow("search unavailable");
    await handler.handle(checkpoint);
    expect(repository.listBatch).toHaveBeenNthCalledWith(2, 100, 50000);
    expect(repository.publish).toHaveBeenCalledTimes(2);
    expect(events.publish).toHaveBeenCalledTimes(2);
  });

  it("skips search writes when existing scores have no pending change", async () => {
    const { handler, repository, events } = setup();
    repository.publish.mockResolvedValue([]);
    const result = await handler.handle(checkpoint);
    expect(result.checkpoint.indexed).toBe(0);
    expect(events.publish).not.toHaveBeenCalled();
    expect(repository.markIndexed).not.toHaveBeenCalled();
  });

  it("retains pending tokens when search fails and retries failed acknowledgements", async () => {
    const { handler, repository, events } = setup();
    events.publish.mockRejectedValueOnce(new Error("search unavailable"));
    await expect(handler.handle(checkpoint)).rejects.toThrow("search unavailable");
    expect(repository.markIndexed).not.toHaveBeenCalled();
    repository.markIndexed.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(handler.handle(checkpoint)).rejects.toThrow("database unavailable");
    await handler.handle(checkpoint);
    expect(events.publish).toHaveBeenCalledTimes(3);
    expect(repository.markIndexed).toHaveBeenCalledTimes(2);
  });

  it("does not write a failed provider request and completes an exhausted pass", async () => {
    const { handler, repository, igdb } = setup();
    igdb.listGameScores.mockRejectedValue(new Error("IGDB unavailable"));
    await expect(handler.handle(checkpoint)).rejects.toThrow("IGDB unavailable");
    expect(repository.publish).not.toHaveBeenCalled();
    repository.listBatch.mockResolvedValue([]);
    expect(await handler.handle(checkpoint)).toMatchObject({ checkpoint: { afterId: 100, complete: true }, complete: true });
  });
});

describe("IGDB game score normalization", () => {
  it("keeps critics and total rating counts distinct and accepts a source correction to no critics", () => {
    expect(parseIgdbGameScores([{ id: 1, aggregated_rating: 96.6, aggregated_rating_count: 3, total_rating_count: 310 },
      { id: 2, total_rating_count: 0 }], [1, 2, 3])).toEqual([
      { igdbId: 1, criticScore: 97, criticScoreCount: 3, ratingCount: 310 },
      { igdbId: 2, criticScore: null, criticScoreCount: null, ratingCount: 0 },
    ]);
  });

  it.each([[{ id: 9 }], [{ id: 1 }, { id: 1 }], [{ id: 1, aggregated_rating: 101 }],
    [{ id: 1, aggregated_rating: NaN }], [{ id: 1, total_rating_count: -1 }]])("rejects invalid or conflicting batches %j", (rows) => {
    expect(() => parseIgdbGameScores(rows, [1, 2])).toThrow();
  });
});
