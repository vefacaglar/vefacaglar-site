import { getDictionary } from "../../dictionaries";
import { tvEpisodeDate, tvRating, type TvEpisode } from "../../lib/tvSeries";
import styles from "./tvSeries.module.css";
export default function TvEpisodes({ episodes, special = false, lang = "en" }: { episodes: TvEpisode[]; special?: boolean; lang?: string }) {
  const dict = getDictionary(lang);
  return <ol className={styles.episodes}>{episodes.map((episode) => {
    const rating = tvRating(episode.rating);
    const date = tvEpisodeDate(episode, new Date(), lang);
    return <li key={episode.id} className={styles.episode}>
      <details>
        <summary className={styles.episodeToggle}>
          <span className={styles.episodeHeading}>
            <span className={styles.episodeNumber}>{special || episode.number === null ? dict.tv_special : `E${String(episode.number).padStart(2, "0")}`}</span>
            <span className={styles.episodeName}>{episode.name || dict.tv_untitled_episode}</span>
          </span>
          <span className={styles.meta}>
            {date && <span>{date}</span>}
            {episode.runtimeMinutes !== null && <span>{episode.runtimeMinutes} {dict.movie_minutes}</span>}
            {rating && <span>TVmaze {rating}</span>}
          </span>
        </summary>
        <div className={styles.episodeBody}>
          {episode.summary && <p className={styles.summary}>{episode.summary}</p>}
          <a className={styles.sourceLink} href={episode.sourceUrl}>{dict.tv_episode_on_tvmaze}</a>
        </div>
      </details>
    </li>;
  })}</ol>;
}
