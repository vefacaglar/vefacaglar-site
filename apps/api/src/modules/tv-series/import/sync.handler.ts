import { inject, injectable } from "tsyringe";
import { TvmazeClient, TvmazeError } from "./tvmaze.client";
import { TvmazeSlice } from "./tvmaze-slice";
import { TV_SOURCE_REPOSITORY, type ITvSourceRepository } from "./tvmaze.types";

@injectable()
export class SyncTvSeriesHandler {
  constructor(private readonly client: TvmazeClient, @inject(TV_SOURCE_REPOSITORY) private readonly repository: ITvSourceRepository) {}
  /** Runs one bounded slice of the durable refresh queue. The worker enqueues a successor while hasMore is true. */
  async handle(progress: (message: string) => void = () => {}) {
    const slice = new TvmazeSlice(this.client, progress);
    const state = await this.repository.state(new Date());
    let pages = 0, shows = 0, hydrated = 0, failed = 0, missing = 0;
    if (!state.updatesCheckedAt || state.updatesCheckedAt.getTime() < Date.now() - 20 * 3600_000) {
      const capturedAt = new Date();
      progress("Checking TVmaze source updates");
      const updates = await slice.require(() => this.client.updates(state.updatesCheckedAt, slice.deadline));
      if (updates) {
        await this.repository.updates(updates, capturedAt);
        progress(`Queued source changes=${updates.length}`);
      }
    }
    const hydrate = async (limit: number) => {
      if (slice.over) return;
      const candidates = await this.repository.candidates(limit, new Date());
      for (const item of candidates) {
        if (slice.over || Date.now() + 45_000 >= slice.deadline) break;
        try {
          const snapshot = await slice.request(() => this.client.hierarchy(item.seriesId, slice.deadline));
          if (!snapshot) break;
          await this.repository.hierarchy(item, snapshot, new Date());
          hydrated++;
          if (hydrated % 10 === 0) progress(`Hierarchy slice hydrated=${hydrated} failed=${failed} missing=${missing}`);
        } catch (error) {
          if (error instanceof TvmazeError && error.status === 404) { await this.repository.missing(item, new Date()); missing++; }
          else {
            await this.repository.failure(item, error instanceof Error && /^[a-z0-9_]+$/.test(error.message) ? error.message : "tvmaze_hierarchy_invalid", new Date(Date.now() + 86400_000));
            failed++;
            await slice.showFailed(item.seriesId, error);
          }
        }
      }
    };
    // Popular and explicitly requested shows are hydrated before the bulk index,
    // and half of every candidate batch advances the oldest remaining work.
    await hydrate(24);
    if (!state.indexComplete) {
      for (let page = state.nextPage; !slice.over && pages < 40 && Date.now() + 20_000 < slice.deadline; page++) {
        const batch = await slice.require(() => this.client.page(page, slice.deadline));
        if (batch === undefined) break;
        if (batch === null) {
          if (page === 0) throw new TvmazeError("tvmaze_empty_catalog");
          await this.repository.completeIndex(new Date());
          progress("TVmaze catalog index pass completed");
          break;
        }
        await this.repository.indexPage(page, batch, new Date());
        pages++;
        shows += batch.length;
        progress(`Catalog page=${page} shows=${shows}`);
      }
    }
    await hydrate(Math.max(0, 60 - hydrated));
    const hasMore = await this.repository.hasMore(new Date());
    return { pages, shows, hydrated, failed, missing, ...slice.finish({ succeeded: hydrated + missing, failed, pages }, hasMore) };
  }
}
