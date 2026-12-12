import { MOVIE_SEARCH_ID } from "./search/movie-search.types";
import { dirtyMovieSearch } from "./search/movie-search-state.repository";
import { injectable } from "tsyringe";
import { and, asc, desc, eq, exists, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql, getTableColumns, type SQL } from "drizzle-orm";
import { movies, moviePeople, movieCompanies, movieGenres, movieEntityLabels, movieCredits, movieCompanyLinks, movieGenreLinks, movieSourceState, moviePopularityState, movieSearchState } from "@vefacaglar/db";
import { DbProvider } from "../../db.provider";
import { MOVIE_POPULARITY_SOURCE_ID } from "./popularity/popularity.types";
import { audienceSourceDetailsSql, audienceSourcesFreshSql, hasPublicMovieInterestSql } from "./popularity/movie-interest-sql";
import { audienceRanking } from "./popularity/audience-ranking";
import { MOVIE_AUDIENCE_SOURCE_ID, type AudienceSourceSummary } from "./popularity/audience.types";
import { utcDay } from "./popularity/wikipedia-interest";
import type { MovieCard } from "./list/list.schema";
import type { IMoviesRepository, MovieListCardExtras, MovieSourceState } from "./movies.repository.interface";
import type { MoviePersonRole } from "./people/detail/detail.schema";
import type { MoviePersonSummary } from "./people/search/search.schema";
import { posterInputsPatch, publicMoviePoster } from "./artwork/poster-source";
import { moviePersonNameMatch, movieTitleMatch } from "./movie-title-search";
import { splitMovieYearQuery } from "./movie-search-year";
import { MOVIE_SEEDS, MOVIE_SOURCE_ID, type EntityLabels, type NormalizedMovie } from "./import/movie-source.types";
import { characterQidsFromQualifiers, isQid, movieSlug, movieSnapshotDisposition, storedMovieTitle } from "./import/wikidata-normalizer";

const publicMovie = () => and(eq(movies.isFilm, true), isNotNull(movies.hydratedAt), isNotNull(movies.title));
const chunks = <T>(rows: T[], size = 500): T[][] => Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => rows.slice(i * size, (i + 1) * size));
const due = (now: Date) => or(isNull(movies.retryAfter), lte(movies.retryAfter, now));

@injectable()
export class DrizzleMoviesRepository implements IMoviesRepository {
  constructor(private readonly dbProvider: DbProvider) {}
  async ensureSourceAndSeeds() {
    return this.dbProvider.transaction(async () => {
      await this.dbProvider.client.insert(movieSourceState).values({ id: MOVIE_SOURCE_ID }).onConflictDoNothing();
      const inserted = await this.dbProvider.client.insert(movies).values(MOVIE_SEEDS.map((qid) => ({ wikidataId: qid, slug: `film-${qid.toLowerCase()}`, seedPriority: 100 }))).onConflictDoNothing({ target: movies.wikidataId }).returning({ id: movies.id });
      return { inserted: inserted.length, state: await this.sourceState() };
    });
  }
  async sourceState(): Promise<MovieSourceState> {
    const [state] = await this.dbProvider.client.select().from(movieSourceState).where(eq(movieSourceState.id, MOVIE_SOURCE_ID));
    if (!state) throw new Error("Movie source state is not initialized");
    return state;
  }
  async saveSourceState(patch: Partial<MovieSourceState>) {
    const cooldown = patch.cooldownUntil;
    await this.dbProvider.client.update(movieSourceState).set({ ...patch,
      // An in-flight successful fact window cannot clear a newer cooldown from
      // the concurrent title-mapping job. Only an expired cooldown can be cleared.
      ...(cooldown === undefined ? {} : { cooldownUntil: cooldown === null
        ? sql`case when ${movieSourceState.cooldownUntil} <= clock_timestamp() then null else ${movieSourceState.cooldownUntil} end`
        : sql`greatest(coalesce(${movieSourceState.cooldownUntil}, ${cooldown.toISOString()}::timestamptz), ${cooldown.toISOString()}::timestamptz)` }),
      updatedAt: new Date() }).where(eq(movieSourceState.id, MOVIE_SOURCE_ID));
  }
  async insertDiscovered(qids: string[]): Promise<number> {
    if (qids.some((qid) => !isQid(qid))) throw new Error("Invalid discovered movie identifier");
    let inserted = 0;
    for (const batch of chunks([...new Set(qids)])) {
      inserted += (await this.dbProvider.client.insert(movies).values(batch.map((qid) => ({ wikidataId: qid, slug: `film-${qid.toLowerCase()}` })))
        .onConflictDoNothing({ target: movies.wikidataId }).returning({ id: movies.id })).length;
    }
    return inserted;
  }
  hydrationCandidates(limit: number, now: Date) {
    return this.dbProvider.client.select({ id: movies.id, wikidataId: movies.wikidataId, sourceRevision: movies.sourceRevision }).from(movies)
      .where(and(isNull(movies.hydratedAt), due(now))).orderBy(
        sql`case when ${movies.popularitySourceDate} = (select source_date from ${moviePopularityState} where id=${MOVIE_AUDIENCE_SOURCE_ID})
          and ${movies.popularitySourceDate} >= (${utcDay(now)}::date - 7)
          then ${movies.popularityScore} else null end desc nulls last`,
        sql`case when ${movies.wikipediaSourceDate} = (select source_date from ${moviePopularityState} where id=${MOVIE_POPULARITY_SOURCE_ID})
          and ${movies.wikipediaSourceDate} < ${utcDay(now)}::date
          and ${movies.wikipediaSourceDate} >= (${utcDay(now)}::date - 7)
          then ${movies.wikipediaViews} else null end desc nulls last`,
        desc(movies.seedPriority), asc(movies.failureCount), asc(movies.createdAt), asc(movies.id)).limit(Math.min(50, limit));
  }
  refreshCandidates(afterId: string | null, limit: number, before: Date, now: Date) {
    return this.dbProvider.client.select({ id: movies.id, wikidataId: movies.wikidataId, sourceRevision: movies.sourceRevision }).from(movies)
      .where(and(isNotNull(movies.hydratedAt), lt(movies.checkedAt, before), due(now), afterId ? gt(movies.id, afterId) : undefined))
      .orderBy(asc(movies.id)).limit(Math.min(50, limit));
  }
  recognitionCandidates(limit: number, now: Date) {
    return this.dbProvider.client.select({ id: movies.id, wikidataId: movies.wikidataId, sourceRevision: movies.sourceRevision }).from(movies)
      .where(and(publicMovie(), or(isNull(movies.wikipediaLanguageCount), lt(movies.creditsVersion, 1)), due(now)))
      .orderBy(asc(movies.id)).limit(Math.min(50, limit));
  }
  async findLabels(qids: string[]) {
    const out: Record<string, { name: string | null; checkedAt: Date }> = {};
    for (const batch of chunks([...new Set(qids)])) {
      const rows = await this.dbProvider.client.select().from(movieEntityLabels).where(inArray(movieEntityLabels.wikidataId, batch));
      for (const row of rows) out[row.wikidataId] = { name: row.name, checkedAt: row.checkedAt };
    }
    return out;
  }
  async labelRefreshCandidates(limit: number, before: Date) {
    return (await this.dbProvider.client.select({ qid: movieEntityLabels.wikidataId }).from(movieEntityLabels)
      .where(lt(movieEntityLabels.checkedAt, before)).orderBy(asc(movieEntityLabels.checkedAt), asc(movieEntityLabels.wikidataId)).limit(Math.min(50, limit))).map((row) => row.qid);
  }
  async writeLabels(labels: EntityLabels, now: Date) {
    await this.dbProvider.transaction(async () => {
      const db = this.dbProvider.client;
      for (const batch of chunks(Object.entries(labels))) {
        if (!batch.length) continue;
        await db.insert(movieEntityLabels).values(batch.map(([wikidataId, name]) => ({ wikidataId, name, checkedAt: now }))).onConflictDoUpdate({ target: movieEntityLabels.wikidataId,
          set: { name: sql`coalesce(excluded.name, ${movieEntityLabels.name})`, checkedAt: now } });
        for (const table of [moviePeople, movieCompanies, movieGenres]) {
          const values = sql.join(batch.map(([qid, name]) => sql`(${qid}::text, ${name}::text)`), sql`, `);
          await db.execute(sql`update ${table} set name=coalesce(v.name,${table.name}), label_checked_at=${now.toISOString()}::timestamptz from (values ${values}) v(qid,name) where ${table.wikidataId}=v.qid`);
        }
      }
    });
  }
  async markEntityFailure(qid: string, code: string, now: Date) {
    await this.dbProvider.client.update(movies).set({ checkedAt: now, errorCode: code.slice(0, 80), failureCount: sql`${movies.failureCount}+1`,
      retryAfter: new Date(now.getTime() + 24 * 60 * 60_000), updatedAt: now }).where(eq(movies.wikidataId, qid));
  }
  async persistMovie(movie: NormalizedMovie, now: Date): Promise<"updated" | "unchanged" | "imdb_conflict"> {
    return this.dbProvider.transaction(async () => {
      const db = this.dbProvider.client;
      const [existing] = await db.select().from(movies).where(eq(movies.wikidataId, movie.wikidataId)).for("update");
      if (!existing) throw new Error("Movie stub is missing");
      const disposition = movieSnapshotDisposition(movie.sourceRevision, existing.sourceRevision, existing.hydratedAt !== null, existing.imdbConflict);
      // English always wins, even at an unchanged revision; a fallback label never replaces a stored title.
      const title = storedMovieTitle(existing.title, movie);
      const poster = posterInputsPatch(existing, { posterFileName: movie.posterFileName, enwikiArticle: movie.enwikiArticle, commonsCategory: movie.commonsCategory, title }, now);
      if (disposition === "unchanged" && existing.creditsVersion >= 1) {
        const recognitionChanged = existing.wikipediaLanguageCount !== movie.wikipediaLanguageCount;
        const titleChanged = existing.title !== title;
        await db.update(movies).set({ ...poster, wikipediaLanguageCount: movie.wikipediaLanguageCount, ...(titleChanged ? { title } : {}),
          ...(recognitionChanged || titleChanged ? { updatedAt: now } : {}), checkedAt: now, failureCount: 0, retryAfter: null, errorCode: null }).where(eq(movies.id, existing.id));
        if (recognitionChanged || titleChanged || poster.posterCandidateVersion !== undefined || poster.posterImageUrl !== undefined) await dirtyMovieSearch(db, existing.id);
        return "unchanged";
      }
      let imdbId = movie.imdbConflict ? existing.imdbId : movie.imdbId;
      let imdbConflict = movie.imdbConflict;
      if (imdbId) {
        await db.execute(sql`select pg_advisory_xact_lock(hashtext(${'movie-imdb:' + imdbId}))`);
        const [owner] = await db.select({ id: movies.id }).from(movies).where(and(eq(movies.imdbId, imdbId), ne(movies.id, existing.id)));
        if (owner) { imdbId = existing.imdbId; imdbConflict = true; }
      }
      const references = [...new Set([...movie.companyQids, ...movie.genreQids, ...movie.credits.flatMap((credit) => [credit.personQid, ...credit.characterQids])])];
      const labels = await this.findLabels(references);
      for (const batch of chunks(references)) await db.insert(movieEntityLabels).values(batch.map((wikidataId) => ({ wikidataId, checkedAt: new Date(0) }))).onConflictDoNothing();
      const personQids = [...new Set(movie.credits.map((credit) => credit.personQid))];
      for (const batch of chunks(personQids)) await db.insert(moviePeople).values(batch.map((wikidataId) => ({ wikidataId, name: labels[wikidataId]?.name ?? null }))).onConflictDoNothing();
      for (const batch of chunks(movie.companyQids)) await db.insert(movieCompanies).values(batch.map((wikidataId) => ({ wikidataId, name: labels[wikidataId]?.name ?? null }))).onConflictDoNothing();
      for (const batch of chunks(movie.genreQids)) await db.insert(movieGenres).values(batch.map((wikidataId) => ({ wikidataId, slug: `genre-${wikidataId.toLowerCase()}`, name: labels[wikidataId]?.name ?? null }))).onConflictDoNothing();
      const people = personQids.length ? await db.select().from(moviePeople).where(inArray(moviePeople.wikidataId, personQids)) : [];
      const companies = movie.companyQids.length ? await db.select().from(movieCompanies).where(inArray(movieCompanies.wikidataId, movie.companyQids)) : [];
      const genres = movie.genreQids.length ? await db.select().from(movieGenres).where(inArray(movieGenres.wikidataId, movie.genreQids)) : [];
      const peopleByQid = new Map(people.map((person) => [person.wikidataId, person.id]));
      await db.update(movies).set({ ...poster, title, originalTitle: movie.originalTitle, description: movie.description,
        slug: existing.hydratedAt ? existing.slug : movieSlug(title, movie.wikidataId), imdbId, imdbConflict,
        releaseDate: movie.releaseDate, releaseYear: movie.releaseYear, releasePrecision: movie.releasePrecision, runtimeMinutes: movie.runtimeMinutes,
        isFilm: movie.isFilm, wikipediaLanguageCount: movie.wikipediaLanguageCount,
        sourceRevision: movie.sourceRevision ?? existing.sourceRevision, sourceModifiedAt: movie.sourceModifiedAt ?? existing.sourceModifiedAt,
        creditsVersion: 1, hydratedAt: now, checkedAt: now, failureCount: 0, retryAfter: null, errorCode: null, updatedAt: now }).where(eq(movies.id, existing.id));
      await db.delete(movieCredits).where(eq(movieCredits.movieId, existing.id));
      await db.delete(movieCompanyLinks).where(eq(movieCompanyLinks.movieId, existing.id));
      await db.delete(movieGenreLinks).where(eq(movieGenreLinks.movieId, existing.id));
      for (const batch of chunks(movie.credits)) await db.insert(movieCredits).values(batch.map((credit) => ({ movieId: existing.id, personId: peopleByQid.get(credit.personQid)!,
        statementId: credit.statementId, roleProperty: credit.roleProperty, rank: credit.rank, qualifiers: credit.qualifiers, characterNames: credit.characterNames })));
      if (companies.length) await db.insert(movieCompanyLinks).values(companies.map((company) => ({ movieId: existing.id, companyId: company.id })));
      if (genres.length) await db.insert(movieGenreLinks).values(genres.map((genre) => ({ movieId: existing.id, genreId: genre.id })));
      await dirtyMovieSearch(db, existing.id);
      return imdbConflict ? "imdb_conflict" : "updated";
    });
  }
  async hasPendingWork(now: Date) {
    const pending = await this.dbProvider.client.select({ id: movies.id }).from(movies).where(and(isNull(movies.hydratedAt), due(now))).limit(1);
    if (pending.length) return true;
    return (await this.labelRefreshCandidates(1, new Date(now.getTime() - 7 * 24 * 60 * 60_000))).length > 0;
  }
  async listPublic(filter: { page: number; limit: number; q?: string }) {
    const { movieIds: _movieIds, ...result } = await this.listPublicMatching(filter);
    return result;
  }
  private async listPublicMatching(filter: { page: number; limit: number; q?: string }, extraFilter?: SQL) {
    // "rango 2011": every title word must match, and films from that year come first.
    const split = splitMovieYearQuery(filter.q);
    const where = and(publicMovie(), extraFilter, movieTitleMatch(split?.words ?? filter.q))!;
    const yearMatch = split ? sql`coalesce(${movies.releaseYear} = ${split.year}, false)` : sql`false`;
    // One statement owns both the ranking descriptor and the page ordering. A
    // concurrent publication cannot expose date A with ordered observations B.
    const rows = await this.dbProvider.client.execute(sql`
      with source as (
        select (select source_date from ${moviePopularityState} where id=${MOVIE_AUDIENCE_SOURCE_ID}) as source_date,
          (select source_details from ${moviePopularityState} where id=${MOVIE_AUDIENCE_SOURCE_ID}) as source_details
      ), ranking as (
        select source_date, source_details, ${audienceSourcesFreshSql(sql`source_details`)}
          and ${hasPublicMovieInterestSql(sql`source_date`)} as is_fresh from source
      ), page as (
        select ${movies.id} as id, ${movies.slug} as slug, ${movies.title} as title,
          ${movies.posterImageUrl} as poster_image_url, ${movies.posterAttribution} as poster_attribution,
          ${movies.enwikiArticle} as poster_article, ${movies.posterResolvedFrom} as poster_origin, ${movies.posterBlockedAt} as poster_blocked_at,
          ${movies.releaseDate} as release_date, ${movies.releaseYear} as release_year, ${movies.runtimeMinutes} as runtime_minutes,
          case when (select is_fresh from ranking) and ${movies.popularitySourceDate} = (select source_date from ranking)
            then ${movies.popularityScore} else null end as interest,
          coalesce(${movies.wikipediaLanguageCount},0) as recognition,
          ${yearMatch} as year_match
        from ${movies} where ${where}
        order by year_match desc, interest desc nulls last, recognition desc, ${movies.title}, ${movies.id}
        limit ${filter.limit} offset ${(filter.page - 1) * filter.limit}
      )
      select coalesce((select jsonb_agg(jsonb_build_object('movieId',id,'slug',slug,'title',title,'releaseDate',release_date,
          'releaseYear',release_year,'runtimeMinutes',runtime_minutes,'posterImageUrl',poster_image_url,'posterAttribution',poster_attribution,
          'posterArticle',poster_article,'posterOrigin',poster_origin,'posterBlockedAt',poster_blocked_at)
          order by year_match desc,interest desc nulls last,recognition desc,title,id) from page),'[]'::jsonb) as items,
        (select count(*) from ${movies} where ${where}) as total,
        (select to_char(source_date,'YYYY-MM-DD') from ranking) as source_date,
        (select is_fresh from ranking) as is_fresh, (select source_details from ranking) as source_details, statement_timestamp() as checked_at
    `);
    const row = rows[0] as unknown as { items: (MovieCard & { movieId: string; posterArticle: string | null; posterOrigin: string | null; posterBlockedAt: string | null })[]; total: string | number; source_date: string | null; is_fresh: boolean; source_details: AudienceSourceSummary[] | null; checked_at: Date | string };
    const ranking = audienceRanking(row.source_details, row.is_fresh, new Date(row.checked_at));
    const items = row.items.map(({ movieId: _movieId, posterArticle, posterOrigin, posterBlockedAt, ...card }) => ({ ...card,
      ...publicMoviePoster({ ...card, enwikiArticle: posterArticle, posterResolvedFrom: posterOrigin, posterBlockedAt }) }));
    return { items, movieIds: row.items.map((item) => item.movieId), total: Number(row.total), ranking };
  }
  async findPublicPerson(wikidataId: string) {
    const db = this.dbProvider.client;
    const person = await this.findPublicPersonHeader(wikidataId);
    if (!person) return null;
    const linkedCredit = exists(db.select({ value: sql`1` }).from(movieCredits).where(and(
      eq(movieCredits.movieId, movies.id), eq(movieCredits.personId, person.id), ne(movieCredits.rank, "deprecated"),
    )));
    // The whole filmography in one unpaged query: newest release year first, unknown years last.
    const rows = await db.select().from(movies).where(and(publicMovie(), linkedCredit))
      .orderBy(sql`${movies.releaseYear} desc nulls last`, asc(movies.title), asc(movies.id));
    const cards = rows.map((movie) => ({ slug: movie.slug, title: movie.title!, releaseDate: movie.releaseDate,
      releaseYear: movie.releaseYear, runtimeMinutes: movie.runtimeMinutes, ...publicMoviePoster(movie) }));
    return { person: { wikidataId: person.wikidataId, name: person.name }, total: cards.length,
      items: await this.personFilms(person.id, rows.map((row) => row.id), cards) };
  }
  async searchPublicPeople(q: string, limit: number): Promise<MoviePersonSummary[]> {
    const match = moviePersonNameMatch(q);
    if (!match) return [];
    return (await this.publicPeopleSummaries(match, limit)).map(({ id: _id, ...person }) => person);
  }
  async hydratePublicPeople(ids: string[]): Promise<MoviePersonSummary[]> {
    if (!ids.length) return [];
    const rows = await this.publicPeopleSummaries(inArray(moviePeople.id, ids), ids.length);
    const byId = new Map(rows.map(({ id, ...person }) => [id, person]));
    // Index order wins; people who are no longer public are dropped (the caller fails closed).
    return ids.flatMap((id) => { const person = byId.get(id); return person ? [person] : []; });
  }
  private async publicPeopleSummaries(filter: SQL, limit: number): Promise<(MoviePersonSummary & { id: string })[]> {
    const credited = and(ne(movieCredits.rank, "deprecated"), publicMovie())!;
    // Rank by public credits; the "known for" film is the person's most widely
    // covered public film (Wikipedia language editions, then page views).
    const rows = await this.dbProvider.client.execute(sql`
      with matched as (
        select ${moviePeople.id} as id, ${moviePeople.wikidataId} as wikidata_id, ${moviePeople.name} as name,
          count(distinct ${movieCredits.movieId}) as credit_count,
          count(distinct ${movieCredits.movieId}) filter (where ${movieCredits.roleProperty} = 'P161') as cast_count,
          count(distinct ${movieCredits.movieId}) filter (where ${movieCredits.roleProperty} = 'P57') as director_count,
          count(distinct ${movieCredits.movieId}) filter (where ${movieCredits.roleProperty} = 'P162') as producer_count,
          count(distinct ${movieCredits.movieId}) filter (where ${movieCredits.roleProperty} = 'P58') as writer_count,
          count(distinct ${movieCredits.movieId}) filter (where ${movieCredits.roleProperty} = 'P1431') as executive_producer_count
        from ${moviePeople}
        join ${movieCredits} on ${movieCredits.personId} = ${moviePeople.id}
        join ${movies} on ${movies.id} = ${movieCredits.movieId}
        where ${moviePeople.wikidataId} is not null and ${moviePeople.name} is not null and btrim(${moviePeople.name}) <> '' and ${filter} and ${credited}
        group by ${moviePeople.id}
        order by credit_count desc, ${moviePeople.name}, ${moviePeople.id}
        limit ${limit}
      )
      select matched.id, matched.wikidata_id, matched.name, matched.cast_count, matched.director_count, matched.producer_count, matched.writer_count, matched.executive_producer_count,
        known.slug as known_slug, known.title as known_title, known.release_year as known_year
      from matched left join lateral (
        select ${movies.slug} as slug, ${movies.title} as title, ${movies.releaseYear} as release_year
        from ${movieCredits} join ${movies} on ${movies.id} = ${movieCredits.movieId}
        where ${movieCredits.personId} = matched.id and ${credited}
        order by (${movieCredits.roleProperty} = case when matched.director_count > 0 then 'P57'
            when matched.cast_count > 0 then 'P161' else 'P162' end) desc,
          ${movies.wikipediaLanguageCount} desc nulls last, ${movies.wikipediaViews} desc nulls last, ${movies.title}, ${movies.id}
        limit 1
      ) known on true
      order by matched.credit_count desc, matched.name, matched.id
    `);
    type Row = { id: string; wikidata_id: string; name: string; cast_count: string | number; director_count: string | number; producer_count: string | number; writer_count: string | number; executive_producer_count: string | number;
      known_slug: string | null; known_title: string | null; known_year: number | null };
    return (rows as unknown as Row[]).map((row) => {
      // Every role on a public credit, in fixed order; the first is the primary role.
      // Keep in sync with the role_property CASE in the known-for ordering above.
      const roles: MoviePersonRole[] = [];
      if (Number(row.director_count) > 0) roles.push("director");
      if (Number(row.cast_count) > 0) roles.push("cast");
      if (Number(row.producer_count) > 0) roles.push("producer");
      if (Number(row.writer_count) > 0) roles.push("writer");
      if (Number(row.executive_producer_count) > 0) roles.push("executive_producer");
      return { id: row.id, wikidataId: row.wikidata_id, name: row.name.trim(), roles,
        knownFor: row.known_slug && row.known_title ? { slug: row.known_slug, title: row.known_title, releaseYear: row.known_year } : null };
    });
  }
  async findDirectorNames(slugs: string[]) {
    if (!slugs.length) return {};
    const rows = await this.dbProvider.client.selectDistinctOn([movies.slug], { slug: movies.slug, name: moviePeople.name }).from(movies)
      .innerJoin(movieCredits, and(eq(movieCredits.movieId, movies.id), eq(movieCredits.roleProperty, "P57"), ne(movieCredits.rank, "deprecated")))
      .innerJoin(moviePeople, eq(moviePeople.id, movieCredits.personId))
      .where(and(publicMovie(), inArray(movies.slug, slugs), isNotNull(moviePeople.name), sql`btrim(${moviePeople.name}) <> ''`))
      .orderBy(movies.slug, sql`(${movieCredits.rank} = 'preferred') desc`, asc(moviePeople.name), asc(movieCredits.statementId));
    return Object.fromEntries(rows.flatMap((row) => row.name?.trim() ? [[row.slug, row.name.trim()]] : []));
  }
  async findListCardExtras(slugs: string[]) {
    if (!slugs.length) return {};
    const db = this.dbProvider.client;
    const named = (column: typeof moviePeople.name | typeof movieGenres.name) => and(isNotNull(column), sql`btrim(${column}) <> ''`);
    const [directorRows, genreRows] = await Promise.all([
      db.select({ slug: movies.slug, name: moviePeople.name }).from(movies)
        .innerJoin(movieCredits, and(eq(movieCredits.movieId, movies.id), eq(movieCredits.roleProperty, "P57"), ne(movieCredits.rank, "deprecated")))
        .innerJoin(moviePeople, eq(moviePeople.id, movieCredits.personId))
        .where(and(publicMovie(), inArray(movies.slug, slugs), named(moviePeople.name)))
        .orderBy(movies.slug, sql`(${movieCredits.rank} = 'preferred') desc`, asc(moviePeople.name), asc(movieCredits.statementId)),
      db.select({ slug: movies.slug, name: movieGenres.name, genreSlug: movieGenres.slug }).from(movies)
        .innerJoin(movieGenreLinks, eq(movieGenreLinks.movieId, movies.id))
        .innerJoin(movieGenres, eq(movieGenres.id, movieGenreLinks.genreId))
        .where(and(publicMovie(), inArray(movies.slug, slugs), named(movieGenres.name)))
        .orderBy(movies.slug, asc(movieGenres.name), asc(movieGenres.slug)),
    ]);
    const extras: Record<string, MovieListCardExtras> = {};
    const entry = (slug: string) => (extras[slug] ??= { directors: [], genres: [] });
    for (const row of directorRows) {
      const name = row.name!.trim();
      const { directors } = entry(row.slug);
      // A person credited by several statements counts once; cards show at most two directors.
      if (directors.length < 2 && !directors.includes(name)) directors.push(name);
    }
    for (const row of genreRows) entry(row.slug).genres.push({ name: row.name!.trim(), slug: row.genreSlug });
    return extras;
  }
  async findPublicPersonHeader(wikidataId: string) {
    const [person] = await this.dbProvider.client.select({ id: moviePeople.id, wikidataId: moviePeople.wikidataId, name: moviePeople.name })
      .from(moviePeople).where(eq(moviePeople.wikidataId, wikidataId));
    return person?.wikidataId ? { ...person, wikidataId: person.wikidataId } : null;
  }
  async hydrateCatalogPage(ids: string[]) {
    // Hydrate cards and validate the index publication in the same database
    // snapshot, saving a round trip without accepting mixed publications.
    const rows = await this.dbProvider.client.select({
      state: { ...getTableColumns(movieSearchState), hasPublicInterest: hasPublicMovieInterestSql(sql`${movieSearchState.publishedSourceDate}`),
        sourceDetails: audienceSourceDetailsSql(sql`${movieSearchState.publishedSourceDate}`) },
      movie: { id: movies.id, slug: movies.slug, title: movies.title,
        releaseDate: movies.releaseDate, releaseYear: movies.releaseYear, runtimeMinutes: movies.runtimeMinutes },
    }).from(movieSearchState).leftJoin(movies, and(publicMovie(), inArray(movies.id, ids)))
      .where(eq(movieSearchState.id, MOVIE_SEARCH_ID));
    const byId = new Map(rows.flatMap(({ movie }) => movie ? [[movie.id, movie] as const] : []));
    const items = ids.flatMap((id) => {
      const movie = byId.get(id);
      return movie ? [{ slug: movie.slug, title: movie.title!, releaseDate: movie.releaseDate,
        releaseYear: movie.releaseYear, runtimeMinutes: movie.runtimeMinutes, posterImageUrl: null, posterAttribution: null }] : [];
    });
    return { items, state: rows[0]?.state ?? null };
  }
  private async personFilms(personId: string, movieIds: string[], items: MovieCard[]) {
    const db = this.dbProvider.client;
    const credits = movieIds.length ? await db.select({ movieId: movieCredits.movieId, roleProperty: movieCredits.roleProperty })
      .from(movieCredits).where(and(eq(movieCredits.personId, personId), inArray(movieCredits.movieId, movieIds), ne(movieCredits.rank, "deprecated")))
      .groupBy(movieCredits.movieId, movieCredits.roleProperty) : [];
    const properties = { P161: "cast", P57: "director", P162: "producer", P58: "writer", P1431: "executive_producer" } as const;
    const roleOrder: MoviePersonRole[] = ["cast", "director", "producer", "writer", "executive_producer"];
    const roles = new Map<string, Set<MoviePersonRole>>();
    for (const credit of credits) {
      const role = properties[credit.roleProperty as keyof typeof properties];
      if (!role) continue;
      const filmRoles = roles.get(credit.movieId) ?? new Set<MoviePersonRole>();
      filmRoles.add(role);
      roles.set(credit.movieId, filmRoles);
    }
    return items.map((item, index) => ({ ...item, roles: roleOrder.filter((role) => roles.get(movieIds[index])?.has(role)) }));
  }
  async findPublicBySlug(slug: string) {
    const db = this.dbProvider.client;
    const [movie] = await db.select().from(movies).where(and(eq(movies.slug, slug), publicMovie()));
    if (!movie) return null;
    const [credits, companies, genres] = await Promise.all([
      db.select({ statementId: movieCredits.statementId, roleProperty: movieCredits.roleProperty, wikidataId: moviePeople.wikidataId, name: moviePeople.name,
        characterNames: movieCredits.characterNames, qualifiers: movieCredits.qualifiers, rank: movieCredits.rank }).from(movieCredits).innerJoin(moviePeople, eq(moviePeople.id, movieCredits.personId))
        .where(and(eq(movieCredits.movieId, movie.id), isNotNull(moviePeople.wikidataId), ne(movieCredits.rank, "deprecated"))).orderBy(asc(movieCredits.roleProperty), asc(moviePeople.name), asc(movieCredits.statementId)),
      db.select({ wikidataId: movieCompanies.wikidataId, name: movieCompanies.name }).from(movieCompanyLinks).innerJoin(movieCompanies, eq(movieCompanies.id, movieCompanyLinks.companyId))
        .where(eq(movieCompanyLinks.movieId, movie.id)).orderBy(asc(movieCompanies.name)),
      db.select({ name: movieGenres.name, slug: movieGenres.slug }).from(movieGenreLinks).innerJoin(movieGenres, eq(movieGenres.id, movieGenreLinks.genreId))
        .where(and(eq(movieGenreLinks.movieId, movie.id), isNotNull(movieGenres.name))).orderBy(asc(movieGenres.name)),
    ]);
    const characterLabels = await this.findLabels([...new Set(credits.flatMap((credit) => characterQidsFromQualifiers(credit.qualifiers)))]);
    return { slug: movie.slug, title: movie.title!, releaseDate: movie.releaseDate, releaseYear: movie.releaseYear, runtimeMinutes: movie.runtimeMinutes,
      ...publicMoviePoster(movie), wikidataId: movie.wikidataId, imdbId: movie.imdbConflict ? null : movie.imdbId, description: movie.description, originalTitle: movie.originalTitle,
      sourceUpdatedAt: movie.sourceModifiedAt?.toISOString() ?? null, genres: genres.map((genre) => ({ ...genre, name: genre.name! })), companies,
      credits: credits.map((credit) => ({ statementId: credit.statementId, role: ({ P161: "cast", P57: "director", P162: "producer", P58: "writer", P1431: "executive_producer" } as const)[credit.roleProperty as "P161" | "P57" | "P162" | "P58" | "P1431"],
        wikidataId: credit.wikidataId!, name: credit.name, characterNames: [...new Set([...credit.characterNames,
          ...characterQidsFromQualifiers(credit.qualifiers).map((qid) => characterLabels[qid]?.name).filter((name): name is string => !!name)])], rank: credit.rank as "normal" | "preferred" | "deprecated" })) };
  }
}
