import { inject, injectable } from "tsyringe";
import { TvmazeClient } from "../import/tvmaze.client";
import { TvmazeSlice } from "../import/tvmaze-slice";
import { TV_CAST_REPOSITORY, type ITvCastRepository, type TvCastItem, type TvCastRole, type TvCrewRole, type PersonProof } from "./tv-cast.types";
import { parseTvPersonIdentities, matchCastBirthdates } from "./tv-cast-normalizer";
import { TvPersonIdentityClient } from "./tv-person-identity.client";
@injectable()
export class RefreshTvCastHandler {
  constructor(private readonly client:TvmazeClient,private readonly identities:TvPersonIdentityClient,@inject(TV_CAST_REPOSITORY)private readonly repository:ITvCastRepository){}
  /** Runs one bounded slice of the durable cast queue. The worker enqueues a successor while hasMore is true. */
  async handle(progress:(message:string)=>void=()=>{}) {
    const slice=new TvmazeSlice(this.client,progress),deadline=slice.deadline,now=new Date(),state=await this.repository.state();let identities;
    if(state.identitiesCheckedAt&&state.identitiesCheckedAt.getTime()>now.getTime()-7*86400_000)identities=parseTvPersonIdentities(state.identityMap);
    else {progress("Fetching exact Wikidata TVmaze person identities");identities=await this.identities.identities(Date.now()+60000);await this.repository.identities(identities,now);}
    const direct=new Map(identities.map(row=>[row.externalId,row.qid]));
    progress(`Verified direct person identities=${direct.size}`);
    await this.repository.prepare(now);
    let shows=0,roles=0,people=0,matched=0,merged=0,failed=0,comparisonAvailable=true;
    while(!slice.over&&Date.now()+20000<deadline&&shows+failed<160) {
      const candidates=await this.repository.candidates(10,new Date());if(!candidates.length)break;
      const batch:{item:TvCastItem;rows:TvCastRole[];crew:TvCrewRole[]}[]=[];
      for(const item of candidates) {
        if(Date.now()+20000>=deadline)break;
        try {
          const snapshot=await slice.request(async()=>{
            let rows=await this.client.cast(item.seriesId,deadline);
            // Confirm an empty main-cast response before replacing known roles.
            if(!rows.length)rows=await this.client.cast(item.seriesId,deadline);
            let crew=await this.client.crew(item.seriesId,deadline);
            if(!crew.length)crew=await this.client.crew(item.seriesId,deadline);
            return{rows,crew};
          });
          if(!snapshot)break;
          batch.push({item,...snapshot});
        }catch(error){
          await this.repository.failure(item,error instanceof Error&&/^[a-z0-9_]+$/.test(error.message)?error.message:"tv_cast_snapshot_invalid",new Date(Date.now()+86400_000));failed++;
          await slice.showFailed(item.seriesId,error);if(slice.over)break;
        }
      }
      if(!batch.length)break;
      const proofs=new Map<number,PersonProof>();
      for(const {rows,crew}of batch)for(const {person}of [...rows,...crew]){const qid=direct.get(person.externalId);if(qid)proofs.set(person.externalId,{qid,method:"tvmaze_person_id"});}
      const pending=[...new Set(batch.flatMap(({rows})=>rows.filter(row=>!proofs.has(row.person.externalId)&&row.person.name&&row.person.birthDate).map(row=>row.person.externalId)))];
      const checkIds=new Set(await this.repository.identityCandidates(pending,new Date(now.getTime()-7*86400_000)));
      let checkedAt=state.identitiesCheckedAt??now;
      // The last batch may pass the slice deadline, but must leave time to publish before the worker stops the child at 210 s.
      if(comparisonAvailable&&checkIds.size)try {
        const selected=batch.map(({item,rows})=>({seriesId:item.seriesId,rows:rows.filter(row=>checkIds.has(row.person.externalId))})).filter(show=>show.rows.length);
        const raw=await this.identities.castBirthdates(selected.map(show=>show.seriesId),Math.min(Date.now()+45000,deadline+30000));
        const filmQids=new Set(await this.repository.existingFilmQids([...new Set(raw.map(row=>row.qid))]));
        for(const [id,proof]of matchCastBirthdates(selected,raw,filmQids,identities))proofs.set(id,proof);
        checkedAt=new Date();
      }catch{comparisonAvailable=false;progress("Qualified cast and birthdate comparison unavailable; retaining exact IDs and previously verified links");}
      for(const {item,rows,crew}of batch)try {
        const result=await this.repository.publish(item,rows,proofs,checkedAt,new Date(),crew);shows++;roles+=rows.length+crew.length;people+=result.people;matched+=result.matched;merged+=result.merged;
        if(shows%10===0)progress(`Cast slice shows=${shows} roles=${roles} linkedPeople=${matched} mergedAliases=${merged} failed=${failed}`);
      }catch(error){await this.repository.failure(item,error instanceof Error&&/^[a-z0-9_]+$/.test(error.message)?error.message:"tv_cast_snapshot_write_failed",new Date(Date.now()+86400_000));failed++;}
    }
    const hasMore=await this.repository.hasMore(new Date());
    return{shows,roles,people,matched,merged,failed,...slice.finish({succeeded:shows,failed},hasMore)};
  }
}
