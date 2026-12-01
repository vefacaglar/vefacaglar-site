import Link from "next/link";
import { notFound } from "next/navigation";
import { getActiveLanguage } from "../../../../lib/lang";
import { localizeHref } from "../../../../lib/localizeHref";
import { decodeUsername, profilePath } from "../../../../lib/profileLibrary";
import { getTvLibrary } from "../../../../lib/tvLibrary";
import { tvSeriesYears } from "../../../../lib/tvSeries";
import PrivateProfile from "../../components/PrivateProfile";
import styles from "./tv-series.module.css";

export default async function ProfileTvSeries({ params }: { params: Promise<{ username: string }> }) {
  const handle = decodeUsername((await params).username);
  const result = await getTvLibrary(handle);
  if (result.kind === "not_found") notFound();
  const lang = await getActiveLanguage();
  if (result.kind === "private") {
    return <PrivateProfile username={handle} path={profilePath(handle, "tv-series")} signedIn={result.signedIn} lang={lang} />;
  }
  const { summary, series, isOwner } = result.data;

  return <section>
    <dl className={styles.summary}>
      <div className={styles.stat}><dt>TV series</dt><dd>{summary.seriesCount}</dd></div>
      <div className={styles.stat}><dt>Saved</dt><dd>{summary.savedSeriesCount}</dd></div>
      <div className={styles.stat}><dt>Rated</dt><dd>{summary.ratedSeriesCount}</dd></div>
      <div className={styles.stat}><dt>Average rating</dt><dd>{summary.averageRating ?? "—"}{summary.averageRating !== null && <span className={styles.unit}>/10</span>}</dd></div>
    </dl>
    {series.length === 0 ? <div className={styles.empty}>
      <h2>No TV series yet</h2>
      <p>Saved and rated TV series will appear here.</p>
      {isOwner && <Link className="btnGhost" href={localizeHref("/explore/tv-series", lang)}>Browse TV series</Link>}
    </div> : <ul className={styles.series}>
      {series.map((item) => <li key={item.id} className={styles.item}>
        <div className={styles.head}>
          <div className={styles.titleRow}>
            <h2><Link href={localizeHref(`/explore/tv-series/${item.id}`, lang)}>{item.title}</Link></h2>
            {tvSeriesYears(item) && <span className={styles.year}>{tvSeriesYears(item)}</span>}
          </div>
          <p className={styles.metrics}>
            <span className={item.rating !== null ? styles.rating : undefined}>{item.rating === null ? "Not rated" : `${item.rating}/10`}</span>
            {item.saved && <span>Saved</span>}
          </p>
        </div>
        {isOwner && <div className={styles.actions}>
          <Link className="btnGhost" href={localizeHref(`/explore/tv-series/${item.id}`, lang)}>Manage TV series</Link>
        </div>}
      </li>)}
    </ul>}
    {series.length > 0 && <p className={styles.attribution}>
      TV series information from <a href="https://www.tvmaze.com">TVmaze</a>, shared under <a href="https://creativecommons.org/licenses/by-sa/4.0/">CC BY-SA</a>.
    </p>}
  </section>;
}
