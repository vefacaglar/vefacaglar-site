import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import type { DbProvider } from "../../../db.provider";
export type TvCampaign = { jobId: string; workerId: string; type: string; stage: string; horizon: string; ceiling: number | null };
export const tvCampaignStorage = new AsyncLocalStorage<TvCampaign>();
export function currentTvCampaign() { return tvCampaignStorage.getStore(); }
/** Lock only at the final checkpoint, after lengthy writes, so heartbeat is not blocked by provider/large snapshot work. */
export async function guardTvCampaign(db: DbProvider["client"], lock = false) {
  const campaign = currentTvCampaign(); if (!campaign) return;
  const rows = await db.execute(sql`select id from jobs where id=${campaign.jobId}::uuid and locked_by=${campaign.workerId} and status='running' and not cancel_requested ${lock ? sql`for share` : sql``}`);
  if (!rows.length) throw new Error("tv_job_lease_or_cancellation_changed");
}
