import "reflect-metadata";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { TvmazeClient } from "./tvmaze.client";
import type { TvmazeRequestRepository } from "./tvmaze-request.repository";
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const failed = (status: number, headers: Record<string, string> = {}) => new Response("", { status, headers });
function setup() {
  const requests = { reserve: vi.fn().mockResolvedValue({ waitMs: 0, cooldownMs: 0 }), cooldown: vi.fn() };
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  return { requests, fetch, client: new TvmazeClient(requests as unknown as TvmazeRequestRepository) };
}
/** Attach the handler before timers run, so a rejection is never unhandled. */
async function settle<T>(work: Promise<T>) {
  const outcome = work.then((value) => ({ value, error: null }), (error) => ({ value: null, error }));
  await vi.runAllTimersAsync();
  return outcome;
}
describe("TvmazeClient", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  it("retries a transient 5xx in its own request slot without a shared cooldown", async () => {
    const { client, fetch, requests } = setup();
    fetch.mockResolvedValueOnce(failed(500)).mockResolvedValueOnce(json([]));
    const { value, error } = await settle(client.cast(1, Date.now() + 150_000));
    expect(error).toBeNull();
    expect(value).toEqual([]);
    expect(requests.reserve).toHaveBeenCalledTimes(2);
    expect(requests.cooldown).not.toHaveBeenCalled();
  });
  it("retries network errors and responses that break off mid-body", async () => {
    const { client, fetch } = setup();
    const broken = new ReadableStream({ start: (controller) => controller.error(new TypeError("terminated")) });
    fetch.mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response(broken, { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(json([]));
    expect((await settle(client.cast(1, Date.now() + 150_000))).value).toEqual([]);
  });
  it.each([
    ["tvmaze_http_500", () => Promise.resolve(failed(500))],
    ["tvmaze_request_failed", () => Promise.reject(new TypeError("fetch failed"))],
  ])("gives up on %s after three tries without a shared cooldown", async (code, respond) => {
    const { client, fetch, requests } = setup();
    fetch.mockImplementation(respond);
    expect((await settle(client.cast(1, Date.now() + 150_000))).error).toMatchObject({ code });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(requests.reserve).toHaveBeenCalledTimes(3);
    expect(requests.cooldown).not.toHaveBeenCalled();
  });
  it.each([
    ["429", 429, {}, 60_000],
    ["5xx with Retry-After", 503, { "retry-after": "120" }, 120_000],
  ])("honors %s with a shared cooldown and no retry", async (_name, status, headers, backoff) => {
    const { client, fetch, requests } = setup();
    fetch.mockResolvedValue(failed(status, headers as Record<string, string>));
    const start = Date.now();
    expect((await settle(client.cast(1, start + 150_000))).error).toMatchObject({ status });
    expect(fetch).toHaveBeenCalledOnce();
    expect(requests.cooldown).toHaveBeenCalledExactlyOnceWith(new Date(start + backoff));
  });
  it("does not retry malformed payloads", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValue(new Response("{", { headers: { "content-type": "application/json" } }));
    expect((await settle(client.cast(1, Date.now() + 150_000))).error).toMatchObject({ code: "tvmaze_invalid_json" });
    expect(fetch).toHaveBeenCalledOnce();
  });
  it("reports an exhausted budget instead of retrying past the deadline", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValue(failed(500));
    expect((await settle(client.cast(1, Date.now() + 500))).error).toMatchObject({ code: "tvmaze_budget_exhausted" });
    expect(fetch).toHaveBeenCalledOnce();
  });
  it("stops retrying when another process starts a cooldown", async () => {
    const { client, fetch, requests } = setup();
    fetch.mockResolvedValue(failed(500));
    requests.reserve.mockResolvedValueOnce({ waitMs: 0, cooldownMs: 0 }).mockResolvedValue({ waitMs: 0, cooldownMs: 90_000 });
    expect((await settle(client.cast(1, Date.now() + 150_000))).error).toMatchObject({ code: "tvmaze_cooldown_active" });
    expect(fetch).toHaveBeenCalledOnce();
  });
});
