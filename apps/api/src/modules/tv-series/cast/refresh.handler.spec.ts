import "reflect-metadata";
import { describe,it,expect,vi } from "vitest";
import { RefreshTvCastHandler } from "./refresh.handler";
import { TvmazeClient,TvmazeError } from "../import/tvmaze.client";
import { TvPersonIdentityClient } from "./tv-person-identity.client";
import type { ITvCastRepository,TvCastRole } from "./tv-cast.types";
const role=(id=500000,birthDate:string|null="1980-01-02"):TvCastRole=>({person:{externalId:id,name:"Actor Example",birthDate,deathDate:null,gender:null,country:null,sourceUpdatedAt:null,sourceUrl:`https://www.tvmaze.com/people/${id}/actor`},characterId:id,characterName:"Character",characterSourceUrl:`https://www.tvmaze.com/characters/${id}/character`,castOrder:0,self:false,voice:null});
function setup(rows=[role()]) {
  const repository:Record<keyof ITvCastRepository,any>={state:vi.fn().mockResolvedValue({identityMap:Array.from({length:1002},(_,i)=>({externalId:i+1,qid:`Q${i+1}`})),identitiesCheckedAt:new Date()}),identities:vi.fn(),prepare:vi.fn(),candidates:vi.fn().mockResolvedValueOnce([{seriesId:1,sourceUrl:"https://www.tvmaze.com/shows/1/example",requestedAt:new Date()}]).mockResolvedValue([]),publish:vi.fn().mockResolvedValue({people:1,matched:1,merged:0}),identityCandidates:vi.fn().mockImplementation(async ids=>ids),existingFilmQids:vi.fn().mockResolvedValue(["Q99999"]),failure:vi.fn(),hasMore:vi.fn().mockResolvedValue(false)};
  const client={cast:vi.fn().mockResolvedValue(rows),crew:vi.fn().mockResolvedValue([]),cooldown:vi.fn()};
  const identities={identities:vi.fn(),castBirthdates:vi.fn().mockResolvedValue([{seriesId:1,showQid:"Q9999",qid:"Q99999",name:"Actor Example",birthDate:"1980-01-02"}])};
  const handler=new RefreshTvCastHandler(client as unknown as TvmazeClient,identities as unknown as TvPersonIdentityClient,repository);
  return{repository,client,identities,handler};
}
describe("RefreshTvCastHandler",()=>{
  it("reuses an existing film actor only after unique exact show/name/full-birthdate evidence and retains multiple roles",async()=>{
    const a=role(),b={...a,characterId:12345,voice:true};const{handler,repository}=setup([a,b]);await handler.handle();
    const args=repository.publish.mock.calls[0];expect(args[1]).toHaveLength(2);expect(args[2].get(500000)).toEqual({qid:"Q99999",method:"show_cast_birthdate"});
  });
  it.each(["wrong birthday","missing birthday","wrong name","ambiguous qid","conflicting birthdays","no film credit","conflicting show","conflicting direct identity"])("leaves an unproved actor nullable: %s",async(reason)=>{
    const{handler,repository,identities}=setup([role(500000,reason==="missing birthday"?null:"1980-01-02")]);
    const candidate={seriesId:1,showQid:"Q9999",qid:"Q99999",name:"Actor Example",birthDate:"1980-01-02"};
    if(reason==="wrong birthday")candidate.birthDate="1980-01-03";
    if(reason==="wrong name")candidate.name="Other Actor";
    let candidates=[candidate];
    if(reason==="ambiguous qid"){candidates.push({...candidate,qid:"Q88888"});repository.existingFilmQids.mockResolvedValue(["Q99999","Q88888"]);}
    if(reason==="conflicting birthdays")candidates.push({...candidate,birthDate:"1980-01-03"});
    if(reason==="conflicting show")candidates.push({...candidate,showQid:"Q8888"});
    if(reason==="no film credit")repository.existingFilmQids.mockResolvedValue([]);
    if(reason==="conflicting direct identity")repository.state.mockResolvedValue({identityMap:[...Array.from({length:1002},(_,i)=>({externalId:i+1,qid:`Q${i+1}`})),{externalId:123456,qid:"Q99999"}],identitiesCheckedAt:new Date()});
    identities.castBirthdates.mockResolvedValue(candidates);await handler.handle();expect(repository.publish.mock.calls[0][2].has(500000)).toBe(false);
  });
  it("rejects an ambiguous two-person match independently of source order",async()=>{
    for(const rows of [[role(),role(500001)],[role(500001),role()]]){const{handler,repository}=setup(rows);await handler.handle();expect(repository.publish.mock.calls[0][2].size).toBe(0);}
  });
  it("confirms an empty response and retains a recovered full snapshot",async()=>{
    const{handler,client,repository}=setup();client.cast.mockResolvedValueOnce([]).mockResolvedValueOnce([role()]);await handler.handle();expect(client.cast).toHaveBeenCalledTimes(2);expect(repository.publish.mock.calls[0][1]).toHaveLength(1);
  });
  it("preserves the previous snapshot when TVmaze refuses a slice without progress",async()=>{
    const{handler,client,repository}=setup();client.cast.mockRejectedValue(new TvmazeError("tvmaze_http_429",429,new Date(Date.now()+600_000)));
    await expect(handler.handle()).rejects.toThrow("tvmaze_http_429");expect(repository.publish).not.toHaveBeenCalled();expect(repository.failure).not.toHaveBeenCalled();
  });
  it("publishes crew with exact identities alongside cast",async()=>{
    const {handler,client,repository}=setup();
    client.crew.mockResolvedValue([{person:role(1).person,role:"Executive Producer"}]);
    await handler.handle();
    expect(repository.publish.mock.calls[0][5]).toEqual([{person:role(1).person,role:"Executive Producer"}]);
    expect(repository.publish.mock.calls[0][2].get(1)).toEqual({qid:"Q1",method:"tvmaze_person_id"});
  });
  it("skips a show whose crew keeps failing without publishing its partial snapshot",async()=>{
    const {handler,client,repository}=setup();
    client.crew.mockRejectedValue(new TvmazeError("tvmaze_http_503",503));
    expect(await handler.handle()).toMatchObject({shows:0,failed:1,hasMore:false});
    expect(repository.publish).not.toHaveBeenCalled();
    expect(repository.failure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({seriesId:1}),"tvmaze_http_503",expect.any(Date));
  });
  it("does not stage partial identity refresh results",async()=>{
    const{handler,repository,identities}=setup();repository.state.mockResolvedValue({identityMap:null,identitiesCheckedAt:null});identities.identities.mockRejectedValue(new Error("incomplete"));await expect(handler.handle()).rejects.toThrow("incomplete");expect(repository.identities).not.toHaveBeenCalled();expect(repository.publish).not.toHaveBeenCalled();
  });
  const slice=(...ids:number[])=>{
    const fixture=setup();fixture.repository.hasMore.mockResolvedValue(true);
    fixture.repository.candidates.mockReset().mockResolvedValueOnce(ids.map(seriesId=>({seriesId,sourceUrl:"",requestedAt:new Date()}))).mockResolvedValue([]);
    return fixture;
  };
  const published=(repository:ReturnType<typeof setup>["repository"])=>repository.publish.mock.calls.map(([item]:[{seriesId:number}])=>item.seriesId);
  it("queues stale shows in every slice and hands the rest to a successor",async()=>{
    const{handler,repository}=slice(1);
    expect(await handler.handle()).toMatchObject({shows:1,hasMore:true,progressMade:true,deferred:false,nextRunAt:null});
    expect(repository.prepare).toHaveBeenCalledOnce();
  });
  it("publishes the other shows of a batch when one keeps failing",async()=>{
    const{handler,client,repository}=slice(1,2,3);
    client.cast.mockImplementation(async(id:number)=>{if(id===2)throw new TvmazeError("tvmaze_http_500",500);return[role()];});
    const progress=vi.fn();expect(await handler.handle(progress)).toMatchObject({shows:2,failed:1,hasMore:true});
    expect(published(repository)).toEqual([1,3]);expect(client.cooldown).not.toHaveBeenCalled();
    expect(progress).toHaveBeenCalledWith("Skipped TVmaze series id=2 error=tvmaze_http_500");
  });
  it("publishes fetched shows before the breaker fails the slice",async()=>{
    const{handler,client,repository}=slice(1,2,3,4,5,6,7,8);
    client.cast.mockResolvedValueOnce([role()]).mockRejectedValue(new TvmazeError("tvmaze_http_500",500));
    await expect(handler.handle()).rejects.toThrow("tvmaze_http_500");
    expect(published(repository)).toEqual([1]);expect(repository.failure).toHaveBeenCalledTimes(5);expect(client.cooldown).toHaveBeenCalledOnce();
  });
  it("publishes fetched shows and hands off when a cooldown outlasts the slice",async()=>{
    const{handler,client,repository}=slice(1,2,3),until=new Date(Date.now()+600_000);
    client.cast.mockResolvedValueOnce([role()]).mockRejectedValue(new TvmazeError("tvmaze_cooldown_active",null,until));
    expect(await handler.handle()).toMatchObject({shows:1,failed:0,hasMore:true,progressMade:true,nextRunAt:until.toISOString()});
    expect(published(repository)).toEqual([1]);expect(repository.failure).not.toHaveBeenCalled();
  });
  it("fails a slice in which ten snapshots were invalid and none was published",async()=>{
    const{handler,client}=slice(1,2,3,4,5,6,7,8,9,10);client.cast.mockRejectedValue(new Error("tv_cast_invalid"));
    await expect(handler.handle()).rejects.toThrow("tv_slice_only_failed_shows");
  });
});
