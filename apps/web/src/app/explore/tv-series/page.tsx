import Link from "next/link";
import LibraryMasthead from "../../../components/library/LibraryMasthead";
import TvPeopleList from "../../../components/tv-series/TvPeopleList";
import { searchTvPeople } from "../../../lib/people";
import TvSeriesCards from "../../../components/tv-series/TvSeriesCards";
import TvAttribution from "../../../components/tv-series/TvAttribution";
import TvSeriesSearch from "../../../components/tv-series/TvSeriesSearch";
import Pagination from "../../components/Pagination";
import { getActiveLanguage } from "../../../lib/lang";
import { getDictionary } from "../../../dictionaries";
import { localizedAlternates } from "../../../lib/seo";
import { localizeHref } from "../../../lib/localizeHref";
import { formatDate } from "../../../lib/formatDate";
import { getTvSeriesList, tvPage } from "../../../lib/tvSeries";
import { libraryMetadata } from "../../../lib/librarySeo";
import styles from "./tv-series.module.css";
export async function generateMetadata() {
  const lang = await getActiveLanguage();
  const dict = getDictionary(lang);
  return libraryMetadata({ section: "tv-series", title: dict["tv-series"], description: dict.tv_description, alternates: localizedAlternates("/explore/tv-series", lang) });
}
export default async function TvSeriesPage({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  const params = await searchParams;
  const page = tvPage(params.page);
  const q = params.q?.trim().slice(0, 140) || "";
  const [lang, data, people] = await Promise.all([getActiveLanguage(), getTvSeriesList(page, q || undefined),
    q && page === 1 ? searchTvPeople(q) : null]);
  const dict = getDictionary(lang);
  return <div>
    <LibraryMasthead title={dict["tv-series"]} subtitle={dict.tv_subtitle}>
      <TvSeriesSearch initialQuery={q} />
    </LibraryMasthead>
    {!!people?.items.length && <section className={styles.people} aria-label={dict.tv_people}>
      <h2 className={styles.sectionTitle}>{dict.tv_people}</h2><TvPeopleList people={people.items} lang={lang} />
    </section>}
    {data?.items.length ? <>
      <TvSeriesCards series={data.items} lang={lang} />
      <Pagination currentPage={page} totalPages={data.totalPages} className={styles.pagination} labels={{ previous: dict.library_previous, next: dict.library_next, pageOf: dict.library_page_of }} />
    </> : <p className={styles.empty}>{q ? people?.items.length ? dict.tv_no_titles : dict.tv_no_results : dict.tv_empty}</p>}
    {!q && data && <p className={styles.ranking}>
      {data.ranking.isFresh ? dict.tv_ranking_popularity : dict.tv_ranking_alphabetical}
      {data.ranking.isFresh && data.ranking.sources.map((source) => <span key={source.provider}> · {source.provider === "tmdb" ? <a href="https://developer.themoviedb.org/docs/daily-id-exports">{dict.tv_tmdb_popularity}</a> : source.provider === "wikipedia" || source.provider === "wikipedia_top" ? <a href="https://doc.wikimedia.org/generated-data-platform/aqs/analytics-api/reference/page-views.html">{dict.tv_wikipedia_interest}</a> : <span>{source.provider}</span>} {source.windowStart === source.sourceDate ? formatDate(source.sourceDate, lang) : `${formatDate(source.windowStart, lang)} – ${formatDate(source.sourceDate, lang)}`}</span>)}
      {" · "}<Link href={localizeHref("/credits", lang)}>{dict.tv_data_credits}</Link>
    </p>}
    <TvAttribution lang={lang} />
  </div>;
}
