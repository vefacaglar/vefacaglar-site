import { getDictionary } from "../dictionaries";

export type GameCompletionTimes = {
  creditsSeconds: number | null;
  extrasSeconds: number | null;
  completionistSeconds: number | null;
  sampleCount: number;
  source: "IGDB";
  updatedAt: string | null;
};

export function formatCompletionDuration(seconds: number, lang = "en"): string {
  const dict = getDictionary(lang);
  if (seconds < 60) return dict.completion_under_minute;
  if (seconds < 3600) return `${Math.round(seconds / 60)} ${dict.movie_minutes}`;
  const hours = Math.round(seconds / 360) / 10;
  return `${new Intl.NumberFormat(lang, { maximumFractionDigits: 1 }).format(hours)} ${dict.completion_hours_unit}`;
}

export function compactCompletionTime(times: GameCompletionTimes | null | undefined, lang = "en"): string | null {
  if (!times) return null;
  const dict = getDictionary(lang);
  const fill = (template: string, seconds: number) => template.replace("{duration}", formatCompletionDuration(seconds, lang));
  if (times.creditsSeconds !== null) return fill(dict.completion_compact_credits, times.creditsSeconds);
  if (times.extrasSeconds !== null) return fill(dict.completion_compact_extras, times.extrasSeconds);
  if (times.completionistSeconds !== null) return fill(dict.completion_compact_hundred, times.completionistSeconds);
  return null;
}

export type CompletionReport = {
  provider: "backloggd" | "ifdb" | "vndb";
  sourceUrl: string;
  scope: string;
  statistic: "reported" | "median_finish" | "average_playtime";
  finishSeconds: number | null;
  masterSeconds: number | null;
  playtimeSeconds: number | null;
  sampleCount: number | null;
  sourceUpdatedAt: string | null;
  fetchedAt: string;
};
export type CompletionSummary = {
  kind: "single" | "agreement" | "range";
  estimateSeconds: number | null;
  lowerSeconds: number;
  upperSeconds: number;
  providers: string[];
  excludedProviders: string[];
};

export const completionProviderName = (provider: string) => ({ igdb: "IGDB", backloggd: "Backloggd", ifdb: "IFDB", vndb: "VNDB" })[provider] ?? provider;

export function formatCompletionSummary(summary: CompletionSummary, lang = "en"): string {
  if (summary.kind === "range") {
    return `${formatCompletionDuration(summary.lowerSeconds, lang)}–${formatCompletionDuration(summary.upperSeconds, lang)}`;
  }
  return formatCompletionDuration(summary.estimateSeconds!, lang);
}

export function compactCompletionEstimate(summary: CompletionSummary | null | undefined, lang = "en"): string | null {
  if (!summary) return null;
  const dict = getDictionary(lang);
  const template = summary.kind === "range" ? dict.completion_compact_range : dict.completion_compact_finish;
  return template.replace("{duration}", formatCompletionSummary(summary, lang));
}

export function compactIndependentCompletion(reports: CompletionReport[] | null | undefined, lang = "en"): string | null {
  const dict = getDictionary(lang);
  for (const report of reports ?? []) {
    if (report.playtimeSeconds !== null) return dict.completion_compact_playtime.replace("{duration}", formatCompletionDuration(report.playtimeSeconds, lang));
    if (report.masterSeconds !== null) return dict.completion_compact_master.replace("{duration}", formatCompletionDuration(report.masterSeconds, lang));
  }
  return null;
}
