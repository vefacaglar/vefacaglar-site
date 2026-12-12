import Link from "next/link";
import { notFound } from "next/navigation";
import { getTvSeason, tvSeriesId, tvSeasonName, tvCount, tvDate } from "../../../../../../lib/tvSeries";
import { getActiveLanguage } from "../../../../../../lib/lang";
import { getDictionary } from "../../../../../../dictionaries";
import { localizedAlternates } from "../../../../../../lib/seo";
import { localizeHref } from "../../../../../../lib/localizeHref";
import { libraryMetadata } from "../../../../../../lib/librarySeo";
import TvAttribution from "../../../../../../components/tv-series/TvAttribution";
import TvEpisodes from "../../../../../../components/tv-series/TvEpisodes";
import styles from "../../../tv-detail.module.css";
type Props = { params: Promise<{ id: string; seasonId: string }> };
export async function generateMetadata({ params }: Props) {
  const values = await params;
  const id = tvSeriesId(values.id), seasonId = tvSeriesId(values.seasonId);
  const [data, lang] = await Promise.all([id === null || seasonId === null ? null : getTvSeason(id, seasonId), getActiveLanguage()]);
  const dict = getDictionary(lang);
  const seasonName = data ? tvSeasonName(data.season, lang) : "";
  return data ? libraryMetadata({ section: "tv-series", title: `${data.series.title} · ${seasonName}`,
    description: dict.tv_season_description.replace("{season}", seasonName).replace("{title}", data.series.title),
    alternates: localizedAlternates(`/explore/tv-series/${data.series.id}/seasons/${data.season.id}`, lang) }) : {};
}
export default async function TvSeasonPage({ params }: Props) {
  const values = await params;
  const id = tvSeriesId(values.id), seasonId = tvSeriesId(values.seasonId);
  if (id === null || seasonId === null) notFound();
  const [data, lang] = await Promise.all([getTvSeason(id, seasonId), getActiveLanguage()]);
  if (!data) notFound();
  const dict = getDictionary(lang);
  const regular = data.episodes.filter((episode) => !episode.isSpecial);
  const specials = data.episodes.filter((episode) => episode.isSpecial);
  return <article className={styles.detail}>
    <header className={styles.header}>
      <Link className={styles.back} href={localizeHref(`/explore/tv-series/${id}`, lang)}>← {data.series.title}</Link>
      <h1 className={styles.title}>{tvSeasonName(data.season, lang)}</h1>
      <p className={styles.byline}>
        {[data.season.episodeCount === null ? null : tvCount(data.season.episodeCount, "episode", lang), data.season.specialCount ? tvCount(data.season.specialCount, "special", lang) : null, tvDate(data.season.premiered, lang)].filter(Boolean).join(" · ")}
      </p>
    </header>
    {data.season.summary && <p className={styles.summary}>{data.season.summary}</p>}
    {data.season.episodeOrder !== null && <p className={styles.note}>{dict.tv_episode_order} · {tvCount(data.season.episodeOrder, "episode", lang)}</p>}
    {data.hierarchyStatus === "pending" && <p className={styles.note}>{dict.tv_episodes_pending}</p>}
    {data.hierarchyStatus === "complete" && data.episodes.length === 0 && <p className={styles.note}>{dict.tv_no_episodes}</p>}
    {regular.length > 0 && <section className={styles.section} aria-labelledby="season-episodes"><h2 id="season-episodes">{dict.tv_episodes}</h2><TvEpisodes episodes={regular} lang={lang} /></section>}
    {specials.length > 0 && <section className={styles.section} aria-labelledby="season-specials"><h2 id="season-specials">{dict.tv_specials}</h2><TvEpisodes episodes={specials} special lang={lang} /></section>}
    <TvAttribution sourceUrl={data.sourceUrl} lang={lang} />
  </article>;
}
