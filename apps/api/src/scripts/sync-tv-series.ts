import "reflect-metadata";
import { config } from "dotenv";
import { resolve } from "node:path";
config({path:resolve(__dirname,"../../../../.env"),quiet:true});
import { container } from "../container";
import { SyncTvSeriesHandler } from "../modules/tv-series/import/sync.handler";
const prefix="[catalog:tv-series] ";
container.resolve(SyncTvSeriesHandler).handle(message=>console.log(prefix+message)).then(result=>{
  console.log(prefix+`slice completed pages=${result.pages} shows=${result.shows} hydrated=${result.hydrated} missing=${result.missing} failed=${result.failed}`);
  // The worker parses this line and enqueues the successor job.
  console.log(prefix+"result "+JSON.stringify(result));
  process.exit(0);
}).catch(error=>{console.error(prefix+(error instanceof Error&&/^[a-z0-9_]+$/.test(error.message)?error.message:"tv_series_sync_failed"));process.exit(1);});
