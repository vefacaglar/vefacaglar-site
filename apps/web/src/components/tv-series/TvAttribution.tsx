import Link from "next/link";
import { getDictionary } from "../../dictionaries";
import { localizeHref } from "../../lib/localizeHref";
import LinkedText from "./LinkedText";
import styles from "./tvSeries.module.css";
export default function TvAttribution({ sourceUrl = "https://www.tvmaze.com", updatedAt, lang = "en" }: { sourceUrl?: string; updatedAt?: string | null; lang?: string }) {
  const dict = getDictionary(lang);
  const updated = updatedAt ? new Intl.DateTimeFormat(lang === "tr" ? "tr-TR" : "en-GB", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(updatedAt)) : null;
  return <footer className={styles.attribution}>
    <p><LinkedText template={dict.tv_attribution} parts={{ source: <a href={sourceUrl}>TVmaze</a>, license: <a href="https://creativecommons.org/licenses/by-sa/4.0/">CC BY-SA</a> }} /></p>
    {updated && <p>{dict.tv_data_updated.replace("{date}", updated)}</p>}
    <Link href={localizeHref("/credits", lang)}>{dict.tv_data_credits}</Link>
  </footer>;
}
