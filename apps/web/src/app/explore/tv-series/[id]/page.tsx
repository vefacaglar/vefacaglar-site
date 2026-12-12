import Link from "next/link";
import { notFound, unstable_rethrow } from "next/navigation";
import { getTvSeries, tvSeriesId, tvSeriesYears, tvSeasonName, tvCount, tvDate, tvRating, tvStatusLabel, tvTypeLabel } from "../../../../lib/tvSeries";
import { getActiveLanguage } from "../../../../lib/lang";
import { getDictionary } from "../../../../dictionaries";
import { localizedAlternates } from "../../../../lib/seo";
import { localizeHref } from "../../../../lib/localizeHref";
import { libraryMetadata } from "../../../../lib/librarySeo";
import TvAttribution from "../../../../components/tv-series/TvAttribution";
import TvEpisodes from "../../../../components/tv-series/TvEpisodes";
import TvCast from "../../../../components/tv-series/TvCast";
import { getSessionUser } from "../../../../lib/session";
import { getMyTvPreferences, type TvPreferences as Preferences } from "../../../../lib/tvPreferences";
import { getLoginHref } from "../../../../lib/oidc";
import TvPreferences from "./TvPreferences";
import styles from "../tv-detail.module.css";
type Props = { params: Promise<{ id: string }> };
export async function generateMetadata({ params }: Props) {
  const id = tvSeriesId((await params).id);
  const [series, lang] = await Promise.all([id === null ? null : getTvSeries(id), getActiveLanguage()]);
  const dict = getDictionary(lang);
  return series ? libraryMetadata({ section: "tv-series", title: series.title, description: series.summary?.slice(0, 180) || dict.tv_metadata_fallback.replace("{title}", series.title),
    alternates: localizedAlternates(`/explore/tv-series/${series.id}`, lang) }) : {};
}
export default async function TvSeriesDetailPage({ params }: Props) {
  const id = tvSeriesId((await params).id);
  if (id === null) notFound();
  const [series, lang, user] = await Promise.all([getTvSeries(id), getActiveLanguage(), getSessionUser()]);
  if (!series) notFound();
  let preferences: Preferences | null = null;
  let preferencesUnavailable = false;
  if (user) {
    try { preferences = await getMyTvPreferences(id); }
    catch (error) { unstable_rethrow(error); preferencesUnavailable = true; }
  }
  const dict = getDictionary(lang);
  const rating = tvRating(series.rating);
  const firstAired = tvDate(series.firstAired ?? series.premiered, lang);
  const lastAired = tvDate(series.lastAired ?? series.ended, lang);
  return <article className={styles.detail}>
    <header className={styles.header}>
      <Link className={styles.back} href={localizeHref("/explore/tv-series", lang)}>← {dict["tv-series"]}</Link>
      <h1 className={styles.title}>{series.title}</h1>
      <p className={styles.byline}>{[tvSeriesYears(series, lang), series.status && tvStatusLabel(series.status, lang), series.type && tvTypeLabel(series.type, lang), series.language].filter(Boolean).join(" · ")}</p>
      {series.genres.length > 0 && <p className={styles.byline}>{series.genres.join(" · ")}</p>}
      <dl className={styles.figures}>
        {series.seasonCount !== null && <div><dt>{dict.tv_seasons}</dt><dd>{series.seasonCount}</dd></div>}
        {series.episodeCount !== null && <div><dt>{dict.tv_episodes}</dt><dd>{series.episodeCount}</dd></div>}
        {series.specialCount !== null && series.specialCount > 0 && <div><dt>{dict.tv_specials}</dt><dd>{series.specialCount}</dd></div>}
        {series.runtimeMinutes !== null && <div><dt>{dict.tv_typical_episode}</dt><dd>{series.runtimeMinutes}<span> {dict.movie_minutes}</span></dd></div>}
        {rating && <div><dt>{dict.tv_tvmaze_rating}</dt><dd>{rating}</dd></div>}
      </dl>
    </header>
    {series.summary && <p className={styles.summary}>{series.summary}</p>}
    {(series.network || series.premiered || series.officialSite) && <dl className={styles.facts}>
      {series.network && <div><dt>{dict.tv_network}</dt><dd>{series.network}</dd></div>}
      {firstAired && <div><dt>{dict.tv_first_aired}</dt><dd>{firstAired}</dd></div>}
      {lastAired && <div><dt>{dict.tv_last_aired}</dt><dd>{lastAired}</dd></div>}
      {series.officialSite && <div><dt>{dict.tv_website}</dt><dd><a href={series.officialSite}>{dict.tv_official_site}</a></dd></div>}
    </dl>}
    {preferences && user ? <TvPreferences key={`${user.id}:${series.id}`} seriesId={series.id} initial={preferences} />
      : <section className={styles.section} aria-labelledby="tv-your-preferences">
        <h2 id="tv-your-preferences">{dict.tv_your_series}</h2>
        {preferencesUnavailable ? <>
          <p className={styles.note}>{dict.tv_preferences_unavailable}</p>
          <a className="btnGhost" href={localizeHref(`/explore/tv-series/${series.id}`, lang)}>{dict.tv_try_again}</a>
        </> : <Link className="btnAccent" href={getLoginHref(localizeHref(`/explore/tv-series/${series.id}`, lang))}>{dict.tv_sign_in}</Link>}
      </section>}
    <section className={styles.section} aria-labelledby="tv-seasons">
      <h2 id="tv-seasons">{dict.tv_seasons}</h2>
      {series.hierarchyStatus === "pending" && <p className={styles.note}>{dict.tv_seasons_pending}</p>}
      {series.hierarchyStatus === "complete" && series.seasons.length === 0 && <p className={styles.note}>{dict.tv_no_seasons}</p>}
      <ul className={styles.seasons}>{series.seasons.map((season) => <li key={season.id}>
        <Link className={styles.seasonLink} href={localizeHref(`/explore/tv-series/${series.id}/seasons/${season.id}`, lang)}>
          <span className={styles.seasonTitle}>{tvSeasonName(season, lang)}</span>
          <span className={styles.seasonMeta}>
            {season.episodeCount !== null && <span>{tvCount(season.episodeCount, "episode", lang)}</span>}
            {season.specialCount !== null && season.specialCount > 0 && <span>{tvCount(season.specialCount, "special", lang)}</span>}
            {tvDate(season.premiered, lang) && <span>{tvDate(season.premiered, lang)}</span>}
            <span aria-hidden="true">→</span>
          </span>
        </Link>
      </li>)}</ul>
    </section>
    <section className={styles.section} aria-labelledby="tv-cast">
      <h2 id="tv-cast">{dict.tv_cast}</h2>
      {series.castStatus === "pending" && <p className={styles.note}>{dict.tv_cast_pending}</p>}
      {series.castStatus === "complete" && series.cast.length === 0 && <p className={styles.note}>{dict.tv_no_cast}</p>}
      <TvCast cast={series.cast} lang={lang} />
    </section>
    {series.orphanSpecials.length > 0 && <section className={styles.section} aria-labelledby="tv-specials">
      <h2 id="tv-specials">{dict.tv_other_specials}</h2>
      <TvEpisodes episodes={series.orphanSpecials} special lang={lang} />
    </section>}
    <TvAttribution sourceUrl={series.sourceUrl} updatedAt={series.hierarchyUpdatedAt} lang={lang} />
  </article>;
}
