import Link from "next/link";
import { getDictionary } from "../../dictionaries";
import { localizeHref } from "../../lib/localizeHref";
import { personHref } from "../../lib/people";
import type { TvCastPerson } from "../../lib/tvSeries";
import styles from "./tvSeries.module.css";
export default function TvCast({ cast, lang }: { cast: TvCastPerson[]; lang: string }) {
  const dict = getDictionary(lang);
  return <ul className={styles.list}>{cast.map((person) => <li className={styles.item} key={person.personId}>
    <Link className={styles.card} href={localizeHref(personHref(person.personId), lang)}>
      <span className={styles.title}>{person.name || dict.tv_unnamed_cast}</span>
      <span className={styles.meta}>{person.roles.map((role) => <span key={role.characterId}>
        {[role.name, role.voice ? dict.person_voice : null, role.self ? dict.person_self : null].filter(Boolean).join(" · ") || dict.person_role_cast}
      </span>)}</span>
    </Link>
  </li>)}</ul>;
}
