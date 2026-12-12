import Link from "next/link";
import { notFound, permanentRedirect } from "next/navigation";
import LibraryMasthead from "../../../../components/library/LibraryMasthead";
import Pagination from "../../../components/Pagination";
import { getPerson, personId, personHref, personCreditHref, personCreditRoles } from "../../../../lib/people";
import { getActiveLanguage } from "../../../../lib/lang";
import { getDictionary } from "../../../../dictionaries";
import LinkedText from "../../../../components/tv-series/LinkedText";
import { localizeHref } from "../../../../lib/localizeHref";
import { localizedAlternates } from "../../../../lib/seo";
import { libraryMetadata } from "../../../../lib/librarySeo";
import { tvDate, tvPage } from "../../../../lib/tvSeries";
import styles from "./person.module.css";
type Props = { params: Promise<{ id: string }>; searchParams: Promise<{ page?: string }> };
export async function generateMetadata({ params }: Props) {
  const id = personId((await params).id);
  const [data, lang] = await Promise.all([id ? getPerson(id) : null, getActiveLanguage()]);
  return data ? libraryMetadata({ title: data.person.name, description: getDictionary(lang).person_credits_description.replace("{name}", data.person.name),
    alternates: localizedAlternates(personHref(data.person.id), lang) }) : {};
}
export default async function PersonProfile({ params, searchParams }: Props) {
  const rawId = (await params).id;
  const id = personId(rawId);
  if (!id) notFound();
  const page = tvPage((await searchParams).page);
  const [data, lang] = await Promise.all([getPerson(id, page), getActiveLanguage()]);
  if (!data) notFound();
  if (data.person.id !== rawId) permanentRedirect(localizeHref(`${personHref(data.person.id)}${page > 1 ? `?page=${page}` : ""}`, lang));
  const { person } = data;
  const dict = getDictionary(lang);
  const born = tvDate(person.birthDate, lang), died = tvDate(person.deathDate, lang);
  return <article>
    <Link className={styles.back} href={localizeHref("/explore", lang)}>← {dict.explore_title}</Link>
    <LibraryMasthead title={person.name} subtitle={dict.person_credits_subtitle} />
    {(person.birthDate || person.deathDate || person.country) && <dl className={styles.facts}>
      {born && <div><dt>{dict.person_born}</dt><dd>{born}</dd></div>}
      {died && <div><dt>{dict.person_died}</dt><dd>{died}</dd></div>}
      {person.country && <div><dt>{dict.person_country}</dt><dd>{person.country}</dd></div>}
    </dl>}
    <section aria-labelledby="person-credits">
      <h2 id="person-credits" className={styles.sectionTitle}>{dict.person_credits_heading}</h2>
      <ul className={styles.credits}>{data.items.map((credit) => <li key={`${credit.kind}:${credit.id}`}>
        <Link className={styles.credit} href={localizeHref(personCreditHref(credit), lang)}>
          <span className={styles.heading}><span className={styles.title}>{credit.title}</span>{credit.releaseYear !== null && <span className={styles.year}>{credit.releaseYear}</span>}</span>
          <span className={styles.meta}><span className={styles.kind}>{credit.kind === "film" ? dict.explore_kind_film : dict.person_kind_tv}</span><span>{personCreditRoles(credit, lang)}</span></span>
        </Link>
      </li>)}</ul>
      <Pagination currentPage={page} totalPages={data.totalPages} className={styles.pagination}
        labels={{ previous: dict.library_previous, next: dict.library_next, pageOf: dict.library_page_of }} />
    </section>
    <footer className={styles.sources}>
      {person.wikidataId && <p><LinkedText template={dict.person_wikidata_source} parts={{ source: <a href={`https://www.wikidata.org/wiki/${person.wikidataId}`}>Wikidata</a> }} /></p>}
      {person.sources.map((source) => <p key={source.provider}><LinkedText template={dict.person_tvmaze_source} parts={{ source: <a href={source.sourceUrl}>TVmaze</a>, license: <a href="https://creativecommons.org/licenses/by-sa/4.0/">CC BY-SA</a> }} /></p>)}
      <Link href={localizeHref("/credits", lang)}>{dict.tv_data_credits}</Link>
    </footer>
  </article>;
}
