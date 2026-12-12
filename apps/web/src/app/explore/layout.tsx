import LibraryShell from "../../components/library/LibraryShell";
import { getDictionary } from "../../dictionaries";
import { getActiveLanguage } from "../../lib/lang";
import { libraryMetadata } from "../../lib/librarySeo";

export async function generateMetadata() {
  const dict = getDictionary(await getActiveLanguage());
  return libraryMetadata({ description: dict.explore_description });
}

export default function ExploreLayout({ children }: { children: React.ReactNode }) {
  return <LibraryShell>{children}</LibraryShell>;
}
