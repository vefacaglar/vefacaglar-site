import { unstable_rethrow } from "next/navigation";
import { getTvLibrary, type TvLibrary } from "../../lib/tvLibrary";

/** Other profile sections remain available while TV library data is unavailable. */
export async function getProfileTvLibrary(username: string): Promise<TvLibrary | null> {
  try {
    const result = await getTvLibrary(username);
    return result.kind === "ok" ? result.data : null;
  } catch (error) {
    unstable_rethrow(error);
    return null;
  }
}
