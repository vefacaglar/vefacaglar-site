import { parseIgdbGameScores } from "../scores/igdb-game-scores";
import { collectCompletionTimes } from "../completion-times/igdb-completion-times";
import { injectable } from "tsyringe";
import {
  normalizeTitle,
  type IIgdbClient,
  type ImportedGame,
  type ImportedGamePage,
  type GameRankingMetadata,
  type ImportedLookup,
  type PopularityPrimitive,
} from "./import.types";
import { parseRankingMetadata } from "./igdb-ranking-metadata";
import { readPopularityPages } from "./igdb-popularity";
import { parseGameModeRows, parseGameModeIds } from "./igdb-game-modes";

const TOKEN_URL = "https://id.twitch.tv/oauth2/token";
const GAMES_URL = "https://api.igdb.com/v4/games";
const POPULARITY_URL = "https://api.igdb.com/v4/popularity_primitives";
const COVER_URL = "https://images.igdb.com/igdb/image/upload/t_cover_big";
const PAGE_SIZE = 500; // IGDB's maximum per request
// IGDB allows 4 requests per second; spacing calls a little wider avoids 429s.
const MIN_REQUEST_INTERVAL_MS = 260;

const FIELDS = [
  "fields id,name,slug,summary,first_release_date,cover.image_id,game_type.type,game_modes,aggregated_rating,aggregated_rating_count,total_rating_count,",
  "genres.name,genres.slug,themes.name,themes.slug,platforms.name,platforms.slug,",
  "involved_companies.developer,involved_companies.publisher,",
  "involved_companies.company.name,involved_companies.company.slug;",
].join(" ");

// Game types worth a catalog entry. Mods, bundles, packs, episodes, updates and
// ports would only add noise or duplicates. Compared after normalizeTitle().
const ALLOWED_GAME_TYPES = new Set(["maingame", "remake", "remaster", "expandedgame", "standaloneexpansion"]);

type IgdbNamed = { name: string; slug: string };
type IgdbGame = {
  id: number;
  name: string;
  slug: string;
  summary?: string;
  first_release_date?: number;
  cover?: { image_id: string };
  game_type?: { type: string };
  game_modes?: number[];
  aggregated_rating?: number;
  aggregated_rating_count?: number;
  total_rating_count?: number;
  genres?: IgdbNamed[];
  themes?: IgdbNamed[];
  platforms?: IgdbNamed[];
  involved_companies?: { developer: boolean; publisher: boolean; company: IgdbNamed }[];
};

/** IGDB API v4 client, authenticated with Twitch client credentials. */
@injectable()
export class IgdbClient implements IIgdbClient {
  private token: { value: string; expiresAt: number } | null = null;
  private lastRequestAt = 0;

  async listCompletionIdentities(igdbIds: number[], signal?: AbortSignal): Promise<{ igdbId: number; slug: string }[]> {
    if (!igdbIds.length) return [];
    if (igdbIds.length > 500 || igdbIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new Error("Invalid completion identity batch");
    const rows = await this.query<IgdbGame>(GAMES_URL,
      `fields id,slug,version_parent,game_type.type; where id=(${[...new Set(igdbIds)].join(",")}) & version_parent=null; limit 500;`, signal);
    return rows.filter((row) => igdbIds.includes(row.id) && /^[a-z0-9][a-z0-9-]{0,179}$/.test(row.slug) &&
      (!row.game_type || ALLOWED_GAME_TYPES.has(normalizeTitle(row.game_type.type))))
      .map((row) => ({ igdbId: row.id, slug: row.slug }));
  }

  async collect(): Promise<import("../completion-times/completion-times.types").GameCompletionTimesRow[]> {
    return collectCompletionTimes((path, body) => this.query<unknown>(`https://api.igdb.com/v4/${path}`, body));
  }

  async findGame(query: string): Promise<ImportedGame | null> {
    const results = await this.query(
      GAMES_URL,
      `search "${query.replace(/"/g, '\\"')}"; ${FIELDS} where version_parent = null; limit 10;`
    );
    if (results.length === 0) return null;

    const wanted = normalizeTitle(query);
    const match = results.find((g) => normalizeTitle(g.name) === wanted) ?? results[0];
    return this.toImportedGame(match);
  }

  async listGames(afterId: number, options: { minRatings?: number } = {}): Promise<ImportedGamePage> {
    // Editions share their base game. Remakes can have parent_game, so eligibility follows game_type.
    const where = [`id > ${afterId}`, "version_parent = null"];
    if (options.minRatings) where.push(`total_rating_count >= ${options.minRatings}`);

    const results = await this.query(GAMES_URL, `${FIELDS} where ${where.join(" & ")}; sort id asc; limit ${PAGE_SIZE};`);
    return {
      lastId: results.length > 0 ? results[results.length - 1].id : null,
      games: results
        .filter((g) => !g.game_type || ALLOWED_GAME_TYPES.has(normalizeTitle(g.game_type.type)))
        .map((g) => this.toImportedGame(g)),
    };
  }

  async listRankingMetadata(igdbIds: number[], signal?: AbortSignal): Promise<GameRankingMetadata[]> {
    if (igdbIds.length === 0) return [];
    if (igdbIds.length > PAGE_SIZE || igdbIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new Error("Invalid IGDB ranking batch");
    const ids = [...new Set(igdbIds)];
    const rows = await this.query<unknown>(GAMES_URL,
      `fields id,game_modes,keywords.name,storyline,websites.url,collections.id,collections.type,collections.as_child_relations.parent_collection; where id=(${ids.join(",")}); limit ${PAGE_SIZE};`, signal);
    return parseRankingMetadata(rows, ids);
  }

  async listGamesByIds(igdbIds: number[], signal?: AbortSignal): Promise<ImportedGame[]> {
    if (igdbIds.length === 0) return [];
    if (igdbIds.length > PAGE_SIZE || igdbIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      throw new Error("Invalid IGDB game batch");
    }
    const ids = [...new Set(igdbIds)];
    const rows = await this.query(GAMES_URL,
      `${FIELDS} where id = (${ids.join(",")}) & version_parent = null; limit ${PAGE_SIZE};`, signal);
    if (!Array.isArray(rows) || rows.some((game) => !ids.includes(game.id) || !game.name || !game.slug)) {
      throw new Error("IGDB returned an invalid game batch");
    }
    return rows.filter((game) => !game.game_type || ALLOWED_GAME_TYPES.has(normalizeTitle(game.game_type.type)))
      .map((game) => this.toImportedGame(game));
  }

  async listPopularity(popularityTypes: number[]): Promise<PopularityPrimitive[]> {
    return readPopularityPages(popularityTypes, (query) => this.query<unknown>(POPULARITY_URL, query));
  }

  async listGameScores(igdbIds: number[], signal?: AbortSignal) {
    if (!igdbIds.length) return [];
    if (igdbIds.length > PAGE_SIZE || igdbIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      throw new Error("Invalid IGDB game score batch");
    }
    const ids = [...new Set(igdbIds)];
    const rows = await this.query<unknown>(GAMES_URL,
      `fields id,aggregated_rating,aggregated_rating_count,total_rating_count; where id=(${ids.join(",")}); limit ${PAGE_SIZE};`, signal);
    return parseIgdbGameScores(rows, ids);
  }

  async listGameModes(igdbIds: number[], signal?: AbortSignal): Promise<{ igdbId: number; gameModeIds: number[] }[]> {
    if (igdbIds.length === 0) return [];
    if (igdbIds.length > PAGE_SIZE || igdbIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      throw new Error("Invalid IGDB game-mode batch");
    }
    const ids = [...new Set(igdbIds)];
    const rows = await this.query<unknown>(GAMES_URL,
      `fields id,game_modes; where id = (${ids.join(",")}); limit ${PAGE_SIZE};`, signal);
    return parseGameModeRows(rows, ids);
  }

  private async query<T = IgdbGame>(url: string, body: string, signal?: AbortSignal): Promise<T[]> {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      await this.throttle();
      const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
      const res = await fetch(url, { method: "POST", headers: await this.authHeaders(requestSignal), body, signal: requestSignal });
      // 429 means we went over 4 req/s; back off briefly and retry.
      if (res.status === 429 && attempt < 5) {
        const retryAfterSeconds = Number(res.headers.get("retry-after"));
        const providerDelay = Number.isFinite(retryAfterSeconds) ? retryAfterSeconds * 1000 : 0;
        await sleep(Math.min(60_000, Math.max(providerDelay, 1000 * 2 ** attempt)), signal);
        continue;
      }
      if (!res.ok) throw new Error(`IGDB request failed: ${res.status} ${await res.text()}`);
      return (await res.json()) as T[];
    }
  }

  /** Spaces requests out so callers never exceed IGDB's 4 req/s limit. */
  private async throttle(): Promise<void> {
    const configured = Number(process.env.IGDB_REQUEST_INTERVAL_MS);
    const interval = Number.isFinite(configured) ? Math.max(MIN_REQUEST_INTERVAL_MS, Math.min(configured, 10_000)) : MIN_REQUEST_INTERVAL_MS;
    const wait = this.lastRequestAt + interval - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastRequestAt = Date.now();
  }

  private toImportedGame(game: IgdbGame): ImportedGame {
    const companies = game.involved_companies ?? [];
    const lookup = (items?: IgdbNamed[]): ImportedLookup[] =>
      (items ?? []).map((i) => ({ name: i.name, slug: i.slug }));

    return {
      igdbId: game.id,
      title: game.name,
      slug: game.slug,
      description: game.summary ?? null,
      coverImageUrl: game.cover ? `${COVER_URL}/${game.cover.image_id}.jpg` : null,
      releaseDate: game.first_release_date
        ? new Date(game.first_release_date * 1000).toISOString().slice(0, 10)
        : null,
      criticScore: game.aggregated_rating != null ? Math.round(game.aggregated_rating) : null,
      criticScoreCount: game.aggregated_rating != null ? (game.aggregated_rating_count ?? null) : null,
      ratingCount: game.total_rating_count ?? null,
      gameModeIds: parseGameModeIds(game.game_modes),
      developers: lookup(companies.filter((c) => c.developer).map((c) => c.company)),
      publishers: lookup(companies.filter((c) => c.publisher).map((c) => c.company)),
      genres: lookup(game.genres),
      platforms: lookup(game.platforms),
      themes: lookup(game.themes),
    };
  }

  private async authHeaders(signal?: AbortSignal): Promise<Record<string, string>> {
    const clientId = process.env.IGDB_CLIENT_ID;
    const clientSecret = process.env.IGDB_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      throw new Error("IGDB_CLIENT_ID and IGDB_CLIENT_SECRET must be set.");
    }

    if (!this.token || this.token.expiresAt <= Date.now()) {
      const params = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "client_credentials",
      });
      const res = await fetch(`${TOKEN_URL}?${params}`, { method: "POST", signal: signal ?? AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`Twitch token request failed: ${res.status}`);
      const data = (await res.json()) as { access_token: string; expires_in: number };
      // Refresh a minute early so a long run never sends an expired token.
      this.token = { value: data.access_token, expiresAt: Date.now() + (data.expires_in - 60) * 1000 };
    }

    return {
      "Client-ID": clientId,
      Authorization: `Bearer ${this.token.value}`,
      Accept: "application/json",
    };
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const finish = () => { signal?.removeEventListener("abort", abort); resolve(); };
    const timer = setTimeout(finish, ms);
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    signal?.addEventListener("abort", abort, { once: true });
  });
}
