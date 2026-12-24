/** Catalog/cast hand-off slices and the one-ID search campaign against disposable PostgreSQL and Meilisearch. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql,eq } from "drizzle-orm";
import { schema,tvSeasons,tvEpisodes } from "@vefacaglar/db";
import { DbProvider } from "../db.provider";
import { TvCampaignRepository } from "../modules/tv-series/daily/tv-campaign.repository";
import { TvDailyJobService } from "../modules/tv-series/daily/tv-daily-job.service";
import { SyncTvSeriesHandler } from "../modules/tv-series/import/sync.handler";
import { DrizzleTvSourceRepository } from "../modules/tv-series/import/tv-source.repository";
import { parseTvShow, parseTvHierarchy } from "../modules/tv-series/import/tvmaze-normalizer";
import { TvmazeClient, TvmazeError } from "../modules/tv-series/import/tvmaze.client";
import { RefreshTvCastHandler } from "../modules/tv-series/cast/refresh.handler";
import { DrizzleTvCastRepository } from "../modules/tv-series/cast/tv-cast.repository";
import { TvPersonIdentityClient } from "../modules/tv-series/cast/tv-person-identity.client";
import { SyncTvIndexHandler } from "../modules/tv-series/search-sync/sync.handler";
import { DrizzleTvIndexRepository } from "../modules/tv-series/search-sync/tv-index.repository";
import { TvIndexClient } from "../modules/tv-series/search-sync/tv-index.client";
async function main() {
  const url=process.env.TV_TEST_DATABASE_URL,meili=process.env.TV_TEST_MEILISEARCH_URL,key=process.env.TV_TEST_MEILISEARCH_API_KEY;
  if(!url||!["127.0.0.1","localhost"].includes(new URL(url).hostname)||!/test|verify|integration/.test(new URL(url).pathname)||!meili||!key||!["127.0.0.1","localhost"].includes(new URL(meili).hostname))throw new Error("Use disposable loopback TV_TEST_DATABASE_URL and TV_TEST_MEILISEARCH_URL/API_KEY");
  process.env.MEILISEARCH_URL=meili;process.env.MEILISEARCH_API_KEY=key;
  const client=postgres(url,{max:5}),db=drizzle(client,{schema}),provider=new DbProvider(db);
  try {
    assert.equal((await db.execute(sql`select count(*)::int n from tv_job_campaigns`))[0].n,0,"Use a fresh migrated daily-test DB");
    // Other integration fixtures can exist, but must not be due in these queues.
    await db.execute(sql`delete from tv_refresh_queue;delete from tv_cast_queue;update tv_source_state set next_page=0,index_complete=false,index_started_at=clock_timestamp(),updates_checked_at=null,cooldown_until=null where id='tvmaze'`);
    const source=new DrizzleTvSourceRepository(provider),castRepo=new DrizzleTvCastRepository(provider),campaigns=new TvCampaignRepository(provider);
    const show=(id:number)=>parseTvShow({id,name:`Daily fixture ${id}`,genres:[],url:`https://www.tvmaze.com/shows/${id}/fixture`,updated:1700000000});
    const hierarchy=(id:number)=>parseTvHierarchy(show(id),[],[]);
    let updates=0,pages=0,hydrated=0,skippedCatalogId=0,lateCatalogId=0,lateHydrations=0,refuseCatalog=false,castCalls=0,skippedCastId=0,invalidCast=false;
    const mockClient={
      cooldown:async()=>{},
      updates:async()=>{updates++;return Array.from({length:126},(_,i)=>({id:i+1,updatedAt:new Date()}));},
      page:async(page:number)=>{if(page>41)return null;pages++;return[show(page*250+1)];},
      hierarchy:async(id:number)=>{
        if(refuseCatalog)throw new TvmazeError("tvmaze_cooldown_active",null,new Date(Date.now()+600_000));
        if(!skippedCatalogId&&hydrated===10)skippedCatalogId=id;
        if(id===skippedCatalogId)throw new TvmazeError("tvmaze_http_500",500);
        hydrated++;
        if(!lateCatalogId){lateCatalogId=id;await db.execute(sql`update tv_refresh_queue set requested_at=requested_at+interval '1 microsecond' where series_id=${id}`);}
        if(id===lateCatalogId)lateHydrations++;
        return {show:show(id),seasons:await db.select().from(tvSeasons).where(eq(tvSeasons.seriesId,id)),episodes:await db.select().from(tvEpisodes).where(eq(tvEpisodes.seriesId,id))};
      },
      cast:async(id:number)=>{
        if(invalidCast)throw new Error("fixture_cast_invalid");
        if(!skippedCastId&&castCalls===10)skippedCastId=id;
        if(id===skippedCastId)throw new TvmazeError("tvmaze_http_500",500);
        castCalls++;return[];
      },
      crew:async()=>[],
    } as unknown as TvmazeClient;
    const identities={identities:async()=>Array.from({length:1002},(_,i)=>({externalId:i+1,qid:`Q${i+1}`})),castBirthdates:async()=>[]} as unknown as TvPersonIdentityClient;
    const catalog=new SyncTvSeriesHandler(mockClient,source),cast=new RefreshTvCastHandler(mockClient,identities,castRepo),indexRepo=new DrizzleTvIndexRepository(provider),indexClient=new TvIndexClient();
    const search=new SyncTvIndexHandler(indexClient,indexRepo),service=new TvDailyJobService(campaigns,search);
    const createJob=async(type:string)=>{const id=randomUUID(),owner=`daily-${id}`;await db.execute(sql`insert into jobs(id,type,status,locked_by,heartbeat_at,attempts)values(${id}::uuid,${type},'running',${owner},now(),1)`);process.env.VEFA_JOB_ID=id;process.env.VEFA_JOB_WORKER_ID=owner;return{id,owner};};
    const resume=async(job:{id:string;owner:string})=>{job.owner+='-resumed';await db.execute(sql`update jobs set locked_by=${job.owner},heartbeat_at=now()where id=${job.id}::uuid`);process.env.VEFA_JOB_ID=job.id;process.env.VEFA_JOB_WORKER_ID=job.owner;};
    const messages:string[]=[],log=(message:string)=>{messages.push(message);};
    /** Follows the hand-off like the worker does, without its pause between jobs. */
    const chain=async<T extends{hasMore:boolean;progressMade:boolean}>(slice:()=>Promise<T>)=>{
      const slices:T[]=[];
      do{slices.push(await slice());assert.ok(slices.length<50,"a chain must end");}while(slices.at(-1)!.hasMore&&slices.at(-1)!.progressMade);
      return slices;
    };
    // A retry admitted by the previous release can still own a half-finished campaign. Slices ignore it.
    const legacyJob=await createJob("catalog.tv-series.sync");
    await db.execute(sql`insert into tv_job_campaigns(job_id,type,stage,failed)values(${legacyJob.id}::uuid,'catalog.tv-series.sync','failed',1)`);
    await db.execute(sql`insert into tv_job_campaign_items(job_id,series_id,failed)values(${legacyJob.id}::uuid,1,true)`);
    const catalogSlices=await chain(()=>catalog.handle(log));
    assert.ok(catalogSlices.length>1,"the queue must need more than one slice");
    assert.equal(updates,1,"later slices must not repeat the daily updates check");
    assert.equal(pages,42,"later slices continue at the page cursor");
    assert.equal(catalogSlices.reduce((sum,slice)=>sum+slice.failed,0),1);
    assert.ok(hydrated>160);
    assert.equal(lateHydrations,2,"a request that arrives during a fetch survives its ACK");
    // Only the broken show remains, due on the next day.
    const queued=await db.execute(sql`select series_id,error_code,due_at>now() later from tv_refresh_queue order by series_id`);
    assert.deepEqual(queued.map(row=>[Number(row.series_id),row.error_code,row.later]),[[skippedCatalogId,"tvmaze_http_500",true]]);
    // A long cooldown defers the chain without touching the show.
    await source.updates([{id:1,updatedAt:new Date()}],new Date());refuseCatalog=true;
    const deferred=await catalog.handle(log);refuseCatalog=false;
    assert.equal(deferred.deferred,true);assert.ok(Date.parse(deferred.nextRunAt!)>Date.now()+500_000);
    assert.equal((await db.execute(sql`select failure_count from tv_refresh_queue where series_id=1`))[0].failure_count,0);
    const castSlices=await chain(()=>cast.handle(log)),castProcessed=castSlices.reduce((sum,slice)=>sum+slice.shows,0);
    assert.ok(castProcessed>160&&castSlices.length>1);
    assert.equal(castSlices.reduce((sum,slice)=>sum+slice.failed,0),1);
    assert.ok(Number((await db.execute(sql`select count(*)::int n from tv_series where cast_complete and crew_complete`))[0].n)>160,"cast and crew snapshots are published");
    assert.equal((await db.execute(sql`select cast_complete from tv_series where id=${skippedCastId}`))[0].cast_complete,false);
    // A systematic bug fails the slice instead of ending a green chain.
    await db.execute(sql`insert into tv_cast_queue(series_id)select id from tv_series where not is_deleted order by id limit 20 on conflict(series_id)do update set due_at=now()`);invalidCast=true;
    await assert.rejects(()=>cast.handle(log),/tv_slice_only_failed_shows/);invalidCast=false;
    assert.ok(messages.length<500,"progress must stay aggregated");
    // Cross former 40x1000 index cap and change dirty state continuously while
    // replaying the fixed captured revisions. Later changes stay pending.
    await db.execute(sql`insert into tv_series(id,name,source_url)select n,'Index daily '||n,'https://www.tvmaze.com/shows/'||n||'/fixture'from generate_series(10000000,10041004)n`);
    await db.execute(sql`insert into tv_search_dirty(series_id)select id from tv_series on conflict(series_id)do update set revision=tv_search_dirty.revision+1`);
    const searchJob=await createJob("search.tv-series.sync");
    let imports=0,failIndex=true;
    const original=indexClient.documents.bind(indexClient);
    let lateIndex=false,earlySearchArrival=false;
    indexClient.documents=async(index,rows)=>{
      if(failIndex&&++imports===3){failIndex=false;throw new Error("fixture_index_transient");}
      if(!earlySearchArrival){earlySearchArrival=true;await db.execute(sql`insert into tv_series(id,name,source_url)values(9000000,'New during scan','https://www.tvmaze.com/shows/9000000/later')`);await db.execute(sql`insert into tv_search_dirty(series_id)values(9000000)`);}
      if((await indexRepo.state()).phase==="dirty"&&rows.length){
        const id=(rows[0]as{id:number}).id;
        await db.execute(sql`update tv_series set name=name||' changed' where id=${id}`);
        await db.execute(sql`insert into tv_search_dirty(series_id)values(${id})on conflict(series_id)do update set revision=tv_search_dirty.revision+1`);
        if(!lateIndex){lateIndex=true;await db.execute(sql`insert into tv_series(id,name,source_url)values(20000000,'Later search title','https://www.tvmaze.com/shows/20000000/later')`);await db.execute(sql`insert into tv_search_dirty(series_id)values(20000000)`);}
      }
      return original(index,rows);
    };
    await assert.rejects(()=>service.run("search.tv-series.sync"),/fixture_index_transient/);
    const before=await indexRepo.state();assert.ok(before.scanCursor!==null);
    await resume(searchJob);
    let laterSearch=false;
    await service.run("search.tv-series.sync",message=>{messages.push(message);if(message.startsWith("Index changed rows="))laterSearch=true;});
    assert.ok(laterSearch);const after=await indexRepo.state();assert.equal(after.phase,"ready");assert.equal(after.buildIndex,null);
    assert.equal(after.rankingReady,false,"newer pending canonical writes must not be labeled current");
    assert.ok((await db.execute(sql`select series_id from tv_search_dirty where series_id=20000000`)).length);
    assert.ok((await db.execute(sql`select series_id from tv_search_dirty where series_id=9000000`)).length,"newly arriving records during scan stay outside its initial member snapshot");
    assert.equal((await db.execute(sql`select count(*)::int n from jobs where id=${searchJob.id}::uuid`))[0].n,1);
    const stats=await fetch(meili.replace(/\/$/,"")+"/indexes/tv_series_en/stats",{headers:{Authorization:`Bearer ${key}`}}).then(response=>response.json())as any;
    assert.ok(stats.numberOfDocuments>41000);
    // A changed worker owner cannot mutate or complete the previous campaign.
    process.env.VEFA_JOB_ID=searchJob.id;process.env.VEFA_JOB_WORKER_ID="old-owner";
    await assert.rejects(()=>service.run("search.tv-series.sync"),/tv_job_lease_or_cancellation_changed/);
    console.log(JSON.stringify({catalogPages:pages,catalogHydrated:hydrated,catalogSlices:catalogSlices.length,castProcessed,castSlices:castSlices.length,indexDocuments:stats.numberOfDocuments,searchSameJobRestart:true,leaseFence:true,progressLines:messages.length}));
  }finally{await client.end({timeout:3});}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
