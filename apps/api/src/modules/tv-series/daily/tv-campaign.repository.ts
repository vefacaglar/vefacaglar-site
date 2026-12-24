import { injectable } from "tsyringe";
import { sql } from "drizzle-orm";
import { DbProvider } from "../../../db.provider";
import { currentTvCampaign, guardTvCampaign, type TvCampaign } from "./tv-campaign";
@injectable()
export class TvCampaignRepository {
  constructor(private readonly dbProvider: DbProvider) {}
  async open(type: string, jobId: string, workerId: string): Promise<TvCampaign> {
    await this.dbProvider.client.execute(sql`insert into tv_job_campaigns(job_id,type) select id,type from jobs where id=${jobId}::uuid and type=${type} and status='running' and locked_by=${workerId} and not cancel_requested on conflict do nothing`);
    const [row] = await this.dbProvider.client.execute(sql`select c.job_id,c.type,c.stage,c.horizon::text,c.ceiling from tv_job_campaigns c join jobs j on j.id=c.job_id where c.job_id=${jobId}::uuid and j.type=${type} and j.status='running' and j.locked_by=${workerId} and not j.cancel_requested`);
    if (!row) throw new Error("tv_job_lease_or_cancellation_changed");
    return { jobId, workerId, type, stage: String(row.stage), horizon: String(row.horizon), ceiling: row.ceiling == null ? null : Number(row.ceiling) };
  }
  async status(){
    const c=currentTvCampaign()!;
    const[row]=await this.dbProvider.client.execute(sql`select stage,processed,failed,horizon::text,(select count(*)::int from tv_job_campaign_items where job_id=${c.jobId}::uuid)remaining from tv_job_campaigns where job_id=${c.jobId}::uuid`);
    return{stage:String(row.stage),processed:Number(row.processed),failed:Number(row.failed),remaining:Number(row.remaining),horizon:String(row.horizon)};
  }
  async assertLease(){await guardTvCampaign(this.dbProvider.client);}
  async startSearch(){
    const c=currentTvCampaign()!;
    await this.dbProvider.transaction(async()=>{
      const db=this.dbProvider.client;await guardTvCampaign(db,true);
      await db.execute(sql`insert into tv_job_campaign_items(job_id,series_id) select ${c.jobId}::uuid,id from tv_series on conflict do nothing`);
      const[row]=await db.execute(sql`select coalesce(max(series_id),0)::int ceiling from tv_job_campaign_items where job_id=${c.jobId}::uuid`);
      c.ceiling=Number(row.ceiling);await db.execute(sql`update tv_job_campaigns set stage='scan',ceiling=${c.ceiling} where job_id=${c.jobId}::uuid`);
    });c.stage="scan";
  }
  async retryFailed(){
    const c=currentTvCampaign()!;
    await this.dbProvider.transaction(async()=>{
      const db=this.dbProvider.client;await guardTvCampaign(db,true);
      await db.execute(sql`update tv_job_campaign_items set failed=false where job_id=${c.jobId}::uuid`);
      await db.execute(sql`update tv_job_campaigns set failed=0,stage='work' where job_id=${c.jobId}::uuid`);
    });c.stage="work";
  }
  async finish() {
    const c=currentTvCampaign()!;
    const result=await this.dbProvider.transaction(async()=>{
      const db=this.dbProvider.client;await guardTvCampaign(db,true);
      const[row]=await db.execute(sql`select processed,(select count(*)::int from tv_job_campaign_items where job_id=${c.jobId}::uuid and failed) failed from tv_job_campaigns where job_id=${c.jobId}::uuid`);
      c.stage=Number(row.failed)?"failed":"complete";
      await db.execute(sql`update tv_job_campaigns set stage=${c.stage},failed=${Number(row.failed)} where job_id=${c.jobId}::uuid`);
      if(!Number(row.failed))await db.execute(sql`delete from tv_job_campaign_items where job_id=${c.jobId}::uuid`);
      return{processed:Number(row.processed),failed:Number(row.failed)};
    });
    if(result.failed)throw new Error("tv_daily_cohort_contains_failed_items");return result;
  }
}
