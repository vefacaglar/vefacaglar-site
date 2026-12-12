import Link from "next/link";
import { getDictionary } from "../../dictionaries";
import type { MovieCard, MoviePersonRole } from "../../lib/movies";
import { localizeHref } from "../../lib/localizeHref";
import { movieCardGenres } from "../../lib/movieGenres";
import styles from "./movieCards.module.css";


export default function MovieCards({ movies, lang }: {
  movies: (MovieCard & { roles?: MoviePersonRole[] })[];
  lang: string;
}) {
  const dict = getDictionary(lang);
  const roleLabels: Record<MoviePersonRole, string> = { cast: dict.movie_role_cast, director: dict.movie_role_director, producer: dict.movie_role_producer, writer: dict.movie_role_writer, executive_producer: dict.movie_role_executive_producer };
  return (
    <ul className={styles.grid}>
      {movies.map((movie) => {
        const roles = movie.roles?.map((role) => roleLabels[role]).join(" · ");
        const directors = movie.directors?.join(", ");
        const genres = movieCardGenres(movie.genres);
        const hasMeta = Boolean(roles) || movie.runtimeMinutes !== null || Boolean(directors) || genres.length > 0;

        return (
          <li key={movie.slug} className={styles.item}>
            <Link href={localizeHref(`/explore/movies/${movie.slug}`, lang)} className={styles.movieCard}>
              <span className={styles.heading}>
                <span className={styles.movieTitle}>{movie.title}</span>
                {movie.releaseYear !== null && <span className={styles.movieYear}>{movie.releaseYear}</span>}
              </span>
              {hasMeta && (
                <span className={styles.metaRow}>
                  {roles && <span className={styles.metaRoles}>{roles}</span>}
                  {movie.runtimeMinutes !== null && <span>{movie.runtimeMinutes} {dict.movie_minutes}</span>}
                  {directors && <span>{directors}</span>}
                  {genres.map((genre) => <span key={genre}>{genre}</span>)}
                </span>
              )}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
