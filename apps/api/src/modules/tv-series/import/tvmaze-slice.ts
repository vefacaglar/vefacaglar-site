import { TvmazeError, type TvmazeClient } from "./tvmaze.client";

/** A wait is only worth it when this much of the slice is left for real work. */
const MIN_WORK_MS = 45_000;

function isProviderFailure(error: unknown): error is TvmazeError {
  return error instanceof TvmazeError && ((error.status ?? 0) >= 500 || error.code === "tvmaze_request_failed");
}
/** TVmaze asked every client to pause. This says nothing about the requested show. */
function isBackoff(error: unknown): error is TvmazeError {
  return error instanceof TvmazeError && (error.status === 429 || error.code === "tvmaze_cooldown_active");
}

/**
 * One bounded slice of a catalog or cast job. It decides what a TVmaze error means: skip one show,
 * wait, hand the rest to the successor job, or fail the attempt because TVmaze is down.
 */
export class TvmazeSlice {
  readonly deadline = Date.now() + 150_000;
  /** No further request can be sent. Handlers store what they already have, then call finish(). */
  over = false;
  private resumeAt: Date | null = null;
  private lastFailure: TvmazeError | null = null;
  private consecutiveFailures = 0;
  private outage = false;
  constructor(private readonly client: Pick<TvmazeClient, "cooldown">, private readonly progress: (message: string) => void) {}

  /** Runs provider requests, waiting out a cooldown that ends in time. Returns undefined once the slice is over. */
  async request<T>(send: () => Promise<T>): Promise<T | undefined> {
    for (;;) {
      try {
        const result = await send();
        this.consecutiveFailures = 0;
        return result;
      } catch (error) {
        if (error instanceof TvmazeError && error.code === "tvmaze_budget_exhausted") { this.over = true; return undefined; }
        if (error instanceof TvmazeError && error.status === 404) this.consecutiveFailures = 0;
        if (!isBackoff(error)) throw error;
        if (error.status === 429) this.lastFailure = error;
        // One extra second absorbs clock drift against the database, which decides when the cooldown ends.
        const waitMs = Math.max(0, error.retryAt.getTime() - Date.now()) + 1000;
        if (Date.now() + waitMs + MIN_WORK_MS > this.deadline) {
          this.resumeAt = error.retryAt;
          this.over = true;
          return undefined;
        }
        this.progress(`Waiting for the TVmaze cooldown until=${error.retryAt.toISOString()}`);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
  }
  /** For index and update requests, which cannot be skipped like a show: their failure ends the attempt. */
  async require<T>(send: () => Promise<T>): Promise<T | undefined> {
    try { return await this.request(send); }
    catch (error) {
      if (isProviderFailure(error)) await this.client.cooldown(error.retryAt);
      throw error;
    }
  }
  /** Call after recording a failed show. Five in a row without an answer from TVmaze end the slice. */
  async showFailed(seriesId: number, error: unknown) {
    if (!isProviderFailure(error)) return;
    this.progress(`Skipped TVmaze series id=${seriesId} error=${error.code}`);
    this.lastFailure = error;
    if (++this.consecutiveFailures < 5) return;
    await this.client.cooldown(error.retryAt);
    this.outage = this.over = true;
  }
  /** Throws when the attempt must fail, otherwise returns the hand-off that the worker reads. */
  finish(done: { succeeded: number; failed: number; pages?: number }, hasMore: boolean) {
    if (this.outage) throw this.lastFailure;
    if (done.failed >= 10 && !done.succeeded) throw new Error("tv_slice_only_failed_shows");
    const more = hasMore || this.resumeAt !== null;
    const advanced = done.succeeded + (done.pages ?? 0) > 0;
    // Without this, slow timeouts that never reach five shows in one slice would keep the chain green during an outage.
    if (more && !advanced && this.lastFailure) throw this.lastFailure;
    const progressMade = advanced || done.failed > 0;
    if (more && !progressMade && !this.resumeAt) throw new Error("tv_slice_made_no_progress");
    // A deferred slice did nothing but meet a cooldown. The worker continues the chain without a fresh retry budget.
    return { hasMore: more, progressMade, deferred: more && !progressMade, nextRunAt: this.resumeAt?.toISOString() ?? null };
  }
}
