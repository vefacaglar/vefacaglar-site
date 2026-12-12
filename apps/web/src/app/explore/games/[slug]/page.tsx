import { notFound, unstable_rethrow } from "next/navigation";
import { cookies } from "next/headers";
import Link from "next/link";
import { Fragment } from "react";
import styles from "./game.module.css";
import { getActiveLanguage } from "../../../../lib/lang";
import { getDictionary } from "../../../../dictionaries";
import { localizeHref } from "../../../../lib/localizeHref";
import { localizedAlternates } from "../../../../lib/seo";
import { libraryMetadata } from "../../../../lib/librarySeo";
import { getGame } from "../../../../lib/data";
import { httpClient } from "../../../../lib/httpClient";
import { getLoginHref } from "../../../../lib/oidc";
import { formatCompletionDuration, formatCompletionSummary, completionProviderName, type GameCompletionTimes, type CompletionReport, type CompletionSummary } from "../../../../lib/gameCompletionTimes";
import { formatDate } from "../../../../lib/formatDate";
import GameLogs, { type GameLog } from "./GameLogs";
import { scoreTier } from "../scoreTier";
import { gameCompanyHref, type GameCompanyRole } from "../../../../lib/gameCompanies";
import { communityPageNumber, getCommunity, type CommunityPage } from "../../../../lib/community";
import { getSessionUser } from "../../../../lib/session";
import CommunitySection from "../../../../components/library/CommunitySection";

type Named = { name: string; slug: string };
type GameDetail = {
  slug: string;
  title: string;
  description: string | null;
  releaseDate: string | null;
  criticScore: number | null;
  criticScoreCount: number | null;
  completionTimes: GameCompletionTimes | null;
  completionReports?: CompletionReport[];
  completionSummary?: CompletionSummary | null;
  completionMasterSummary?: CompletionSummary | null;
  developers: Named[];
  publishers: Named[];
  genres: Named[];
  themes: Named[];
  platforms: { id: string; name: string; slug: string }[];
};

interface GameProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ communityPage?: string; lang?: string }>;
}

export async function generateMetadata(props: GameProps) {
  const params = await props.params;
  const lang = await getActiveLanguage();
  const game = (await getGame(params.slug)) as GameDetail | null;
  // Unknown game: the games layout's library metadata applies.
  if (!game) return {};
  return libraryMetadata({
    section: "games",
    title: game.title,
    description: game.description?.slice(0, 160) || getDictionary(lang).games_subtitle,
    alternates: localizedAlternates(`/explore/games/${game.slug}`, lang),
  });
}

/** The signed-in user's logs, or null when nobody (valid) is signed in. */
async function getMyLogs(slug: string): Promise<GameLog[] | null> {
  const token = (await cookies()).get("session_token")?.value;
  if (!token) return null;
  const res = await httpClient.get(`/api/games/${encodeURIComponent(slug)}/logs`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(`Game logs fetch failed: ${res.status}`);
  return ((await res.json()) as { items: GameLog[] }).items;
}

export default async function Game(props: GameProps) {
  const params = await props.params;
  const lang = await getActiveLanguage();
  const dict = getDictionary(lang);
  const game = (await getGame(params.slug)) as GameDetail | null;
  if (!game) notFound();

  const query = await props.searchParams;
  let community: CommunityPage | null = null;
  try { community = await getCommunity("games", game.slug, communityPageNumber(query.communityPage)); }
  catch (error) { unstable_rethrow(error); }

  const [logs, user] = await Promise.all([getMyLogs(game.slug), getSessionUser()]);
  const loginHref = getLoginHref(localizeHref(`/explore/games/${game.slug}`, lang));

  const companyLinks = (items: Named[], role: GameCompanyRole) => items.map((company, index) => (
    <Fragment key={company.slug}>
      {index > 0 && ", "}
      <Link href={localizeHref(gameCompanyHref(role, company.slug), lang)} className={styles.companyLink}>
        {company.name}
      </Link>
    </Fragment>
  ));
  const year = game.releaseDate?.slice(0, 4) ?? null;
  const durations = game.completionTimes;
  const completionEstimates = [
    { label: dict.completion_reported_finish, summary: game.completionSummary },
    { label: dict.completion_reported_mastery, summary: game.completionMasterSummary },
  ].filter(({ summary }) => summary && summary.kind !== "single");
  const completionCategories = durations ? [
    { label: dict.completion_to_credits, seconds: durations.creditsSeconds },
    { label: dict.completion_with_extras, seconds: durations.extrasSeconds },
    { label: dict.completion_hundred, seconds: durations.completionistSeconds },
  ].filter((category) => category.seconds !== null) : [];

  type Fact = { label: string; text?: string; tags?: string[]; companies?: Named[]; companyRole?: GameCompanyRole };
  const facts: Fact[] = (
    [
      { label: dict.released, text: game.releaseDate ? formatDate(game.releaseDate, lang) : "" },
      { label: dict.developers, companies: game.developers, companyRole: "developer" },
      { label: dict.publishers, companies: game.publishers, companyRole: "publisher" },
      { label: dict.genres, tags: game.genres.map((g) => g.name) },
      { label: dict.themes, tags: game.themes.map((t) => t.name) },
      { label: dict.platforms, tags: game.platforms.map((p) => p.name) },
    ] as Fact[]
  ).filter((fact) => fact.text || fact.tags?.length || fact.companies?.length);

  return (
    <article>
      <header className={styles.hero}>
        <div className={styles.heading}>
          <p className={styles.back}>
            <Link href={localizeHref("/explore/games", lang)}>← {dict.back_to_games}</Link>
          </p>
          <h1 className={styles.title}>{game.title}</h1>
          {game.developers.length > 0 && <p className={styles.byline}>{companyLinks(game.developers, "developer")}</p>}
          {game.genres.length > 0 && (
            <p className={styles.heroMeta}>{game.genres.map((g) => g.name).join(" · ")}</p>
          )}

          {(year || game.criticScore !== null) && (
            <dl className={styles.figures}>
              {year && (
                <div className={styles.figure}>
                  <dt>{dict.released}</dt>
                  <dd className={styles.figureValue}>{year}</dd>
                </div>
              )}
              {game.criticScore !== null && (
                <div className={styles.figure} data-tier={scoreTier(game.criticScore)}>
                  <dt>{dict.critic_score}</dt>
                  <dd className={styles.figureValue}>
                    {game.criticScore}
                    <span className={styles.figureUnit}>/100</span>
                  </dd>
                  {game.criticScoreCount ? (
                    <dd className={styles.figureNote}>
                      {dict.critic_reviews.replace("{count}", String(game.criticScoreCount))}
                    </dd>
                  ) : null}
                </div>
              )}
            </dl>
          )}
        </div>
      </header>

      <div className={styles.body}>
        <div className={styles.main}>
          {game.description && <p className={styles.description}>{game.description}</p>}

          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>{dict.completion_heading}</h2>
            {completionEstimates.length > 0 && (
              <div className={styles.completionEstimates}>
                {completionEstimates.map(({ label, summary }) => summary ? (
                  <div key={label}>
                    <h3 className={styles.completionEstimateLabel}>{label}</h3>
                    <p className={styles.completionEstimateValue}>{formatCompletionSummary(summary, lang)}</p>
                    <p className={styles.completionSource}>
                      {summary.kind === "range" ? dict.completion_sources_differ : summary.kind === "agreement" ? dict.completion_agreeing : dict.completion_single_source}{" "}
                      {summary.providers.map(completionProviderName).join(" · ")}
                      {summary.excludedProviders.length > 0 && ` · ${dict.completion_outlier.replace("{providers}", summary.excludedProviders.map(completionProviderName).join(", "))}`}
                    </p>
                  </div>
                ) : null)}
              </div>
            )}
            {(game.completionReports?.length ?? 0) > 0 && (
              <p className={styles.completionSource}>{dict.completion_scope_note}</p>
            )}
            {durations && (
              <div className={styles.completionReport}>
                <h3 className={styles.completionReportTitle}>IGDB</h3>
                <dl className={styles.completionTimes}>
                  {completionCategories.map((category) => (
                    <div key={category.label}>
                      <dt>{category.label}</dt>
                      <dd>{formatCompletionDuration(category.seconds!, lang)}</dd>
                    </div>
                  ))}
                </dl>
                <p className={styles.completionSource}>
                  {(durations.sampleCount === 1 ? dict.completion_igdb_samples_one : dict.completion_igdb_samples_many).replace("{count}", String(durations.sampleCount))}
                  {durations.sampleCount < 3 && ` ${dict.completion_limited_sample}`}
                  {durations.updatedAt && ` ${dict.completion_updated.replace("{date}", formatDate(durations.updatedAt, lang))}`}
                </p>
              </div>
            )}
            {(game.completionReports ?? []).map((report) => (
              <div key={report.provider} className={styles.completionReport}>
                <h3 className={styles.completionReportTitle}>
                  <a href={report.sourceUrl} target="_blank" rel="noopener noreferrer">{completionProviderName(report.provider)}</a>
                </h3>
                <dl className={styles.completionTimes}>
                  {report.finishSeconds !== null && <div><dt>{report.statistic === "median_finish" ? dict.completion_median_one_ending : dict.completion_to_finish}</dt><dd>{formatCompletionDuration(report.finishSeconds, lang)}</dd></div>}
                  {report.masterSeconds !== null && <div><dt>{dict.completion_to_master}</dt><dd>{formatCompletionDuration(report.masterSeconds, lang)}</dd></div>}
                  {report.playtimeSeconds !== null && <div><dt>{dict.completion_average_playtime}</dt><dd>{formatCompletionDuration(report.playtimeSeconds, lang)}</dd></div>}
                </dl>
                <p className={styles.completionSource}>
                  {report.scope}.
                  {report.sampleCount !== null && ` ${(report.sampleCount === 1 ? dict.completion_votes_one : dict.completion_votes_many).replace("{count}", String(report.sampleCount))}`}
                  {report.sampleCount !== null && report.sampleCount < 3 && ` ${dict.completion_limited_sample}`}
                  {` ${dict.completion_checked.replace("{date}", formatDate(report.fetchedAt, lang))}`}
                </p>
              </div>
            ))}
            {!durations && !(game.completionReports?.length) && <p className={styles.completionSource}>{dict.completion_none}</p>}
          </section>

          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>{dict.my_logs}</h2>
            {logs === null ? (
              <Link href={loginHref} className="btnAccent">
                {dict.login_to_log}
              </Link>
            ) : (
              <>
                <GameLogs slug={game.slug} logs={logs} userId={user?.id ?? null} isProfilePublic={user?.isProfilePublic ?? false} />
                <p className={styles.libraryLink}>
                  <Link href={localizeHref("/profile", lang)}>{dict.view_profile}</Link>
                </p>
              </>
            )}
          </section>
          <CommunitySection data={community} path={`/explore/games/${game.slug}`} params={query} lang={lang} />
        </div>

        {facts.length > 0 && (
          <aside className={styles.aside}>
            <h2 className={styles.asideTitle}>{dict.details}</h2>
            <dl className={styles.credits}>
              {facts.map((fact) => (
                <div key={fact.label} className={styles.credit}>
                  <dt>{fact.label}</dt>
                  <dd>{fact.companies && fact.companyRole
                    ? companyLinks(fact.companies, fact.companyRole)
                    : fact.tags ? fact.tags.join(", ") : fact.text}</dd>
                </div>
              ))}
            </dl>
          </aside>
        )}
      </div>

      <footer className={styles.source}>
        <p>
          {dict.source_game_detail}{" "}
          <a href={`https://www.igdb.com/games/${encodeURIComponent(game.slug)}`} target="_blank" rel="noopener noreferrer">
            IGDB
          </a>
          .
        </p>
      </footer>
    </article>
  );
}
