import "reflect-metadata";
import { afterEach,describe,it,expect,vi } from "vitest";
import { TvDailyJobService } from "./tv-daily-job.service";
import type { TvCampaignRepository } from "./tv-campaign.repository";
import type { SyncTvIndexHandler } from "../search-sync/sync.handler";
const id="00000000-0000-4000-8000-000000000001";
function setup(type:string){
  vi.stubEnv("VEFA_JOB_ID",id);vi.stubEnv("VEFA_JOB_WORKER_ID","worker");
  const state={jobId:id,workerId:"worker",type,stage:"init",horizon:"2026-11-22 00:00:00.123456+00",ceiling:null};
  const campaigns={status:vi.fn().mockResolvedValue({stage:"work",processed:0,remaining:10,failed:0,horizon:"2026-11-22"}),open:vi.fn().mockResolvedValue(state),startSearch:vi.fn().mockImplementation(async()=>{state.stage="scan";}),assertLease:vi.fn(),retryFailed:vi.fn().mockImplementation(async()=>{state.stage="work";}),finish:vi.fn().mockImplementation(async()=>{state.stage="complete";return{processed:500,failed:0};})};
  const search={handle:vi.fn()};
  const service=new TvDailyJobService(campaigns as unknown as TvCampaignRepository,search as unknown as SyncTvIndexHandler);
  return{state,campaigns,search,service};
}
afterEach(()=>vi.unstubAllEnvs());
describe("TvDailyJobService",()=>{
  it("publishes a complete daily snapshot once across retries",async()=>{
    const{service}=setup("catalog.tv-series.popularity.refresh");const operation=vi.fn().mockResolvedValue({generation:1});
    expect(await service.runSnapshot("catalog.tv-series.popularity.refresh",operation)).toEqual({generation:1});
    expect(await service.runSnapshot("catalog.tv-series.popularity.refresh",operation)).toEqual({resumedComplete:true});expect(operation).toHaveBeenCalledOnce();
  });
  it("resumes the same search snapshot after a failure without starting it again",async()=>{
    const{service,search,campaigns,state}=setup("search.tv-series.sync");
    search.handle.mockRejectedValueOnce(new Error("index failed"));
    await expect(service.run("search.tv-series.sync")).rejects.toThrow("index failed");
    expect(state.stage).toBe("scan");
    search.handle.mockResolvedValue({published:true,hasMore:false,progressMade:true});
    await service.run("search.tv-series.sync");expect(campaigns.startSearch).toHaveBeenCalledOnce();
  });
  it("publishes once and exits even if newer work is pending for tomorrow",async()=>{
    const{service,search,campaigns}=setup("search.tv-series.sync");
    search.handle.mockResolvedValueOnce({published:false,hasMore:true,progressMade:true}).mockResolvedValueOnce({published:true,hasMore:true,progressMade:true});
    await service.run("search.tv-series.sync");expect(search.handle).toHaveBeenCalledTimes(2);expect(campaigns.finish).toHaveBeenCalledOnce();
  });
  it("fails explicitly instead of spinning without progress",async()=>{
    const{service,search}=setup("search.tv-series.sync");search.handle.mockResolvedValue({published:false,hasMore:true,progressMade:false});
    await expect(service.run("search.tv-series.sync")).rejects.toThrow("tv_daily_search_made_no_progress");expect(search.handle).toHaveBeenCalledOnce();
  });
  it("stops before another chunk when job ownership/cancellation changes",async()=>{
    const{service,search,campaigns}=setup("search.tv-series.sync");search.handle.mockResolvedValue({published:false,hasMore:true,progressMade:true});
    campaigns.assertLease.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("lost lease"));
    await expect(service.run("search.tv-series.sync")).rejects.toThrow("lost lease");expect(search.handle).toHaveBeenCalledOnce();
  });
  it("rejects the catalog and cast jobs, which run as hand-off slices",async()=>{
    const{service}=setup("catalog.tv-series.sync");
    await expect(service.run("catalog.tv-series.sync")).rejects.toThrow("tv_daily_job_type_invalid");
  });
});
