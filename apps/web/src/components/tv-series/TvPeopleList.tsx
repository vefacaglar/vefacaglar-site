import Link from "next/link";
import { localizeHref } from "../../lib/localizeHref";
import { personHref, type TvPersonSummary } from "../../lib/people";
import { personRoleLabel } from "../../lib/personRoles";
import styles from "../movies/movieCards.module.css";
export default function TvPeopleList({ people, lang }: { people: TvPersonSummary[]; lang: string }) {
  return <ul className={styles.grid}>{people.map((person) => <li key={person.id} className={styles.item}>
    <Link href={localizeHref(personHref(person.id), lang)} className={styles.card}>
      <span className={styles.title}>{person.name}</span>
      <span className={styles.details}>{person.roles.map((role) => personRoleLabel(role, lang)).join(" · ")}</span>
    </Link>
  </li>)}</ul>;
}
