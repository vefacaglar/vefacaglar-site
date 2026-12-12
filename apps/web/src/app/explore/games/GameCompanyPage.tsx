import Link from "next/link";
import { notFound } from "next/navigation";
import LibraryMasthead from "../../../components/library/LibraryMasthead";
import { getActiveLanguage } from "../../../lib/lang";
import { getDictionary } from "../../../dictionaries";
import { localizeHref } from "../../../lib/localizeHref";
import { localizedAlternates } from "../../../lib/seo";
import { libraryMetadata } from "../../../lib/librarySeo";
import { gameCompanyHref, getGameCompany, type GameCompanyRole } from "../../../lib/gameCompanies";
import Pagination from "../../components/Pagination";
import GameGrid from "./GameGrid";
import styles from "./company.module.css";
import libraryStyles from "./games.module.css";

export async function gameCompanyMetadata(role: GameCompanyRole, slug: string, page: number) {
  const lang = await getActiveLanguage();
  const dict = getDictionary(lang);
  const data = await getGameCompany(role, slug, page);
  if (!data) return {};
  const label = role === "developer" ? dict.developers : dict.publishers;
  return libraryMetadata({
    section: "games",
    title: `${data.company.name} · ${label}`,
    description: dict.company_description.replace("{label}", label).replace("{name}", data.company.name),
    alternates: localizedAlternates(gameCompanyHref(role, data.company.slug), lang),
  });
}

export default async function GameCompanyPage({ role, slug, page }: {
  role: GameCompanyRole;
  slug: string;
  page: number;
}) {
  const lang = await getActiveLanguage();
  const dict = getDictionary(lang);
  const data = await getGameCompany(role, slug, page);
  if (!data) notFound();

  const label = role === "developer" ? dict.developers : dict.publishers;
  const total = new Intl.NumberFormat(lang).format(data.total);
  const subtitle = (data.total === 1 ? dict.company_games_one : dict.company_games_many)
    .replace("{label}", label)
    .replace("{count}", total);

  return (
    <div>
      <p className={styles.back}>
        <Link href={localizeHref("/explore/games", lang)}>← {dict.company_back}</Link>
      </p>
      <LibraryMasthead title={data.company.name} subtitle={subtitle} />
      {data.items.length > 0 ? (
        <GameGrid games={data.items} lang={lang} />
      ) : (
        <p className={styles.empty}>
          {data.total === 0 ? dict.company_empty : dict.company_empty_page}
          {data.total > 0 && (
            <> <Link href={localizeHref(gameCompanyHref(role, data.company.slug), lang)}>{dict.company_first_page}</Link>.</>
          )}
        </p>
      )}
      <Pagination
        currentPage={data.page}
        totalPages={data.totalPages}
        className={libraryStyles.pagination}
        labels={{ previous: dict.library_previous, next: dict.library_next, pageOf: dict.library_page_of }}
      />
    </div>
  );
}
