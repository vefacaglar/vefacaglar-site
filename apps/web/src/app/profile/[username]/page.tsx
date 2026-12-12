import { notFound } from "next/navigation";
import Link from "next/link";
import styles from "../profile.module.css";
import { getActiveLanguage } from "../../../lib/lang";
import { getDictionary } from "../../../dictionaries";
import { localizeHref } from "../../../lib/localizeHref";
import { formatDate } from "../../../lib/formatDate";
import {
  decodeUsername,
  getProfileLibrary,
  profilePath,
  type LibraryActivityItem,
} from "../../../lib/profileLibrary";
import ProfileEmpty from "../components/ProfileEmpty";
import PrivateProfile from "../components/PrivateProfile";
import { sortShelf } from "../libraryShelf";
import { activityStatusLabel } from "../../explore/games/gameLogStatus";
import { getProfileMovieLibrary } from "../movieLibrary";
import { getProfileTvLibrary } from "../tvLibrary";
import { tvSeriesYears } from "../../../lib/tvSeries";

const RECENT_COUNT = 12;

function PencilIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M10.5 2.5 13.5 5.5 5.5 13.5H2.5V10.5L10.5 2.5Z" stroke="currentColor" strokeWidth="1.25" />
      <path d="M8.5 4.5 11.5 7.5" stroke="currentColor" strokeWidth="1.25" />
    </svg>
  );
}

interface OverviewProps {
  params: Promise<{ username: string }>;
}

type Stat = {
  label: string;
  value: string;
  unit?: string;
  /** 0–1 share drawn as a bar under the value. */
  share?: number;
};

export default async function ProfileOverview(props: OverviewProps) {
  const { username } = await props.params;
  const handle = decodeUsername(username);
  const result = await getProfileLibrary(handle);
  if (result.kind === "not_found") notFound();

  const lang = await getActiveLanguage();
  if (result.kind === "private") {
    return <PrivateProfile username={handle} path={profilePath(handle)} signedIn={result.signedIn} lang={lang} />;
  }

  const library = result.data;
  const [movieLibrary, tvLibrary] = await Promise.all([getProfileMovieLibrary(handle), getProfileTvLibrary(handle)]);
  const dict = getDictionary(lang);
  const { summary, games, recentActivity, user, isOwner } = library;
  const name = user.displayName || user.username;

  const fallbackActivity: LibraryActivityItem[] = sortShelf(games, "activity").map((g) => ({
    slug: g.slug,
    title: g.title,
    coverImageUrl: null,
    status: g.status,
    playtimeHours: g.playtimeHours,
    activityAt: g.lastActivityAt || g.lastLoggedAt,
    logId: g.latestLogId,
  }));
  const recent = (recentActivity && recentActivity.length > 0 ? recentActivity : fallbackActivity).slice(
    0,
    RECENT_COUNT
  );

  const stats: Stat[] = [
    { label: dict.stat_games, value: String(summary.gameCount) },
    {
      label: dict.stat_completed,
      value: String(summary.completedCount),
      unit: summary.gameCount > 0 ? `/${summary.gameCount}` : undefined,
      share: summary.gameCount > 0 ? summary.completedCount / summary.gameCount : undefined,
    },
    { label: dict.stat_hours, value: String(summary.playtimeHours), unit: dict.hours_short },
    {
      label: dict.stat_avg_rating,
      value: summary.averageRating !== null ? String(summary.averageRating) : "—",
      unit: summary.averageRating !== null ? "/100" : undefined,
      share: summary.averageRating !== null ? summary.averageRating / 100 : undefined,
    },
  ];

  return (
    <>
      <dl className={styles.stats}>
        {stats.map((stat) => (
          <div key={stat.label} className={styles.stat}>
            <dt className={styles.statLabel}>{stat.label}</dt>
            <dd className={styles.statValue}>
              {stat.value}
              {stat.unit && <span className={styles.statUnit}>{stat.unit}</span>}
            </dd>
          </div>
        ))}
      </dl>

      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <h2 className={styles.sectionTitle}>{dict.recent_activity}</h2>
          {summary.gameCount > 0 && (
            <Link href={localizeHref(profilePath(user.username, "games"), lang)} className={styles.sectionLink}>
              {dict.see_all_games.replace("{count}", String(summary.gameCount))}
            </Link>
          )}
        </div>
        {recent.length === 0 ? (
          <ProfileEmpty isOwner={isOwner} name={name} lang={lang} />
        ) : (
          <ul className={styles.activityList}>
            {recent.map((item, idx) => {
              const href = localizeHref(`/explore/games/${item.slug}`, lang);
              const editHref =
                isOwner && item.logId
                  ? localizeHref(`/explore/games/${item.slug}/logs/${encodeURIComponent(item.logId)}`, lang)
                  : null;
              return (
                <li
                  key={`${item.slug}-${item.activityAt}-${idx}`}
                  className={styles.activityItem}
                  data-status={item.status}
                >
                  <div className={styles.activityMain}>
                    <span className={styles.activityMarker} aria-hidden="true" />
                    <Link href={href} className={styles.activityTitle}>
                      {item.title}
                    </Link>
                  </div>
                  <div className={styles.activityMeta}>
                    {item.playtimeHours !== null && item.playtimeHours > 0 && (
                      <span className={styles.activityHours}>
                        {item.playtimeHours}
                        <span className={styles.activityUnit}>{dict.hours_short}</span>
                      </span>
                    )}
                    <span className={styles.activityStatus}>{activityStatusLabel(dict, item.status)}</span>
                    {editHref && (
                      <Link
                        href={editHref}
                        className={styles.activityEdit}
                        aria-label={dict.list_edit_log_for.replace("{title}", item.title)}
                        title={dict.log_edit_title}
                      >
                        <PencilIcon />
                      </Link>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <h2 className={styles.sectionTitle}>{dict.movies}</h2>
          {movieLibrary && movieLibrary.summary.filmCount > 0 && (
            <Link href={localizeHref(profilePath(user.username, "movies"), lang)} className={styles.sectionLink}>
              {dict.movie_view_all}
            </Link>
          )}
        </div>
        {!movieLibrary ? (
          <p className={styles.muted}>{dict.movie_library_unavailable}</p>
        ) : (
          <>
            <dl className={styles.stats}>
              <div className={styles.stat}><dt className={styles.statLabel}>{dict.movies}</dt><dd className={styles.statValue}>{movieLibrary.summary.filmCount}</dd></div>
              <div className={styles.stat}><dt className={styles.statLabel}>{dict.movie_films_watched}</dt><dd className={styles.statValue}>{movieLibrary.summary.watchedFilmCount}</dd></div>
              <div className={styles.stat}><dt className={styles.statLabel}>{dict.movie_watches}</dt><dd className={styles.statValue}>{movieLibrary.summary.watchCount}</dd></div>
              <div className={styles.stat}><dt className={styles.statLabel}>{dict.movie_average_rating}</dt><dd className={styles.statValue}>{movieLibrary.summary.averageRating ?? "—"}{movieLibrary.summary.averageRating !== null && <span className={styles.statUnit}>/10</span>}</dd></div>
            </dl>
            {movieLibrary.movies.length === 0 ? (
              <p className={styles.muted}>{dict.movie_library_hint}</p>
            ) : (
              <ul className={styles.movieShelf}>
                {movieLibrary.movies.slice(0, 6).map((movie) => (
                  <li key={movie.slug} className={styles.movieShelfItem}>
                    <Link href={localizeHref(`/explore/movies/${movie.slug}`, lang)} className={styles.movieShelfCard}>
                      <span className={styles.movieShelfTitle}>{movie.title}</span>
                      <span className={styles.movieShelfMeta}>
                        <span className={movie.rating !== null ? styles.movieShelfRating : undefined}>
                          {movie.rating === null ? dict.movie_not_rated : `${movie.rating}/10`}
                        </span>
                        <span>
                          {movie.watchCount} {movie.watchCount === 1 ? dict.movie_watch_singular : dict.movie_watch_plural}
                        </span>
                        {movie.lastWatchedOn && (
                          <time dateTime={movie.lastWatchedOn}>{formatDate(movie.lastWatchedOn, lang)}</time>
                        )}
                        {movie.releaseYear !== null && (
                          <span className={styles.movieShelfYear}>{movie.releaseYear}</span>
                        )}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>
      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <h2 className={styles.sectionTitle}>{dict["tv-series"]}</h2>
          {tvLibrary && tvLibrary.summary.seriesCount > 0 && (
            <Link href={localizeHref(profilePath(user.username, "tv-series"), lang)} className={styles.sectionLink}>
              {dict.tv_profile_view_all}
            </Link>
          )}
        </div>
        {!tvLibrary ? <p className={styles.muted}>{dict.tv_profile_unavailable}</p> : <>
          <dl className={styles.stats}>
            <div className={styles.stat}><dt className={styles.statLabel}>{dict["tv-series"]}</dt><dd className={styles.statValue}>{tvLibrary.summary.seriesCount}</dd></div>
            <div className={styles.stat}><dt className={styles.statLabel}>{dict.tv_profile_on_list}</dt><dd className={styles.statValue}>{tvLibrary.summary.savedSeriesCount}</dd></div>
            <div className={styles.stat}><dt className={styles.statLabel}>{dict.tv_profile_rated}</dt><dd className={styles.statValue}>{tvLibrary.summary.ratedSeriesCount}</dd></div>
            <div className={styles.stat}><dt className={styles.statLabel}>{dict.movie_average_rating}</dt><dd className={styles.statValue}>{tvLibrary.summary.averageRating ?? "—"}{tvLibrary.summary.averageRating !== null && <span className={styles.statUnit}>/10</span>}</dd></div>
          </dl>
          {tvLibrary.series.length === 0 ? <p className={styles.muted}>{dict.tv_profile_empty_hint}</p> : (
            <ul className={styles.movieShelf}>
              {tvLibrary.series.slice(0, 6).map((series) => (
                <li key={series.id} className={styles.movieShelfItem}>
                  <Link href={localizeHref(`/explore/tv-series/${series.id}`, lang)} className={styles.movieShelfCard}>
                    <span className={styles.movieShelfTitle}>{series.title}</span>
                    <span className={styles.movieShelfMeta}>
                      <span className={series.rating !== null ? styles.movieShelfRating : undefined}>{series.rating === null ? dict.movie_not_rated : `${series.rating}/10`}</span>
                      {series.saved && <span>{dict.tv_profile_on_list}</span>}
                      {tvSeriesYears(series) && <span className={styles.movieShelfYear}>{tvSeriesYears(series)}</span>}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {tvLibrary.series.length > 0 && <p className={styles.muted}>
            TV series information from <a href="https://www.tvmaze.com">TVmaze</a>, shared under <a href="https://creativecommons.org/licenses/by-sa/4.0/">CC BY-SA</a>.
          </p>}
        </>}
      </section>
    </>
  );
}
