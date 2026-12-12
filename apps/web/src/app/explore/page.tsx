import Link from "next/link";
import ExploreGrid, { type ExploreGame } from "../../components/explore/ExploreGrid";
import LibraryMasthead from "../../components/library/LibraryMasthead";
import { getPublicGames } from "../../lib/data";
import { getActiveLanguage } from "../../lib/lang";
import { getDictionary } from "../../dictionaries";
import { libraryMetadata } from "../../lib/librarySeo";
import { localizeHref } from "../../lib/localizeHref";
import TvSeriesCards from "../../components/tv-series/TvSeriesCards";
import { getTvSeriesList } from "../../lib/tvSeries";
import { getPublicMovies } from "../../lib/movies";
import { localizedAlternates } from "../../lib/seo";
import styles from "./explore.module.css";

const PREVIEW_SIZE = 6;

export async function generateMetadata() {
  const lang = await getActiveLanguage();
  const dict = getDictionary(lang);
  return libraryMetadata({
    title: dict.explore_title,
    description: dict.explore_description,
    alternates: localizedAlternates("/explore", lang),
  });
}

export default async function ExplorePage() {
  const [lang, gamesData, moviesData, tvData] = await Promise.all([
    getActiveLanguage(),
    getPublicGames(1),
    getPublicMovies(1),
    getTvSeriesList(1, undefined, PREVIEW_SIZE),
  ]);
  const dict = getDictionary(lang);
  const games: ExploreGame[] = ((gamesData?.items ?? []) as ExploreGame[])
    .slice(0, PREVIEW_SIZE);
  const movies = (moviesData?.items ?? []).slice(0, PREVIEW_SIZE);

  return <div>
    <LibraryMasthead title={dict.explore_title} subtitle={dict.explore_description} />
    <section className={styles.section} aria-labelledby="explore-games">
      <div className={styles.sectionHeader}>
        <h2 className={styles.sectionTitle} id="explore-games">{dict.games}</h2>
        <Link className={styles.viewAll} href={localizeHref("/explore/games", lang)}>{dict.explore_view_all_games}</Link>
      </div>
      <ExploreGrid games={games} movies={[]} lang={lang} emptyMessage={dict.explore_no_games} />
    </section>
    <section className={styles.section} aria-labelledby="explore-movies">
      <div className={styles.sectionHeader}>
        <h2 className={styles.sectionTitle} id="explore-movies">{dict.movies}</h2>
        <Link className={styles.viewAll} href={localizeHref("/explore/movies", lang)}>{dict.movie_view_all}</Link>
      </div>
      <ExploreGrid games={[]} movies={movies} lang={lang} emptyMessage={dict.explore_no_movies} />
    </section>
    <section className={styles.section} aria-labelledby="explore-tv-series">
      <div className={styles.sectionHeader}>
        <h2 className={styles.sectionTitle} id="explore-tv-series">{dict["tv-series"]}</h2>
        <Link className={styles.viewAll} href={localizeHref("/explore/tv-series", lang)}>{dict.explore_view_all_tv_series}</Link>
      </div>
      {tvData?.items.length ? <TvSeriesCards series={tvData.items} lang={lang} /> : <p>{dict.explore_no_tv_series}</p>}
    </section>
  </div>;
}
