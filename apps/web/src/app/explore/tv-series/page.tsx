import Link from "next/link";
import LibraryMasthead from "../../../components/library/LibraryMasthead";
import TvPeopleList from "../../../components/tv-series/TvPeopleList";
import { searchTvPeople } from "../../../lib/people";
import TvSeriesCards from "../../../components/tv-series/TvSeriesCards";
import TvAttribution from "../../../components/tv-series/TvAttribution";
import TvSeriesSearch from "../../../components/tv-series/TvSeriesSearch";
import Pagination from "../../components/Pagination";
import { getActiveLanguage } from "../../../lib/lang";
import { getTvSeriesList, tvPage } from "../../../lib/tvSeries";
import { libraryMetadata } from "../../../lib/librarySeo";
import styles from "./tv-series.module.css";
export const metadata = libraryMetadata({ section: "tv-series", title: "TV Series", description: "Explore TV series, seasons, and episodes." });
export default async function TvSeriesPage({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  const params = await searchParams;
  const page = tvPage(params.page);
  const q = params.q?.trim().slice(0, 140) || "";
  const [lang, data, people] = await Promise.all([getActiveLanguage(), getTvSeriesList(page, q || undefined),
    q && page === 1 ? searchTvPeople(q) : null]);
  return <div>
    <LibraryMasthead title="TV Series" subtitle="Discover series, seasons, and episodes.">
      <TvSeriesSearch initialQuery={q} />
    </LibraryMasthead>
    {!!people?.items.length && <section className={styles.people} aria-label="People">
      <h2 className={styles.sectionTitle}>People</h2><TvPeopleList people={people.items} lang={lang} />
    </section>}
    {data?.items.length ? <>
      <TvSeriesCards series={data.items} lang={lang} />
      <Pagination currentPage={page} totalPages={data.totalPages} className={styles.pagination} labels={{ previous: "← Previous", next: "Next →", pageOf: "Page {current} of {total}" }} />
    </> : <p className={styles.empty}>{q ? people?.items.length ? "No TV series titles match your search." : "No TV series or people match your search." : "TV series are being added to the catalog."}</p>}
    {!q && data && <p className={styles.ranking}>
      {data.ranking.isFresh ? "Current popularity" : "Ordered by title"}
      {data.ranking.isFresh && data.ranking.sources.map((source) => <span key={source.provider}> · {source.provider === "tmdb" ? <a href="https://developer.themoviedb.org/docs/daily-id-exports">TMDB popularity</a> : source.provider === "wikipedia" ? <a href="https://doc.wikimedia.org/generated-data-platform/aqs/analytics-api/reference/page-views.html">Wikipedia interest</a> : <span>{source.provider}</span>} {source.windowStart === source.sourceDate ? source.sourceDate : `${source.windowStart}–${source.sourceDate}`}</span>)}
      {" · "}<Link href="/credits">Data credits</Link>
    </p>}
    <TvAttribution />
  </div>;
}
