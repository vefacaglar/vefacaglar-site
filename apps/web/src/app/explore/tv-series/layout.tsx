import { getActiveLanguage } from "../../../lib/lang";
import { getDictionary } from "../../../dictionaries";
import { libraryMetadata } from "../../../lib/librarySeo";

export async function generateMetadata() {
  const dict = getDictionary(await getActiveLanguage());
  return libraryMetadata({ section: "tv-series", description: dict.tv_description });
}

export default function TvSeriesLayout({ children }: { children: React.ReactNode }) { return children; }
