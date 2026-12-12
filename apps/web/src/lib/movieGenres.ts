/** Wikidata genre labels are lowercase and usually end in " film"; show them as short capitalized names. */
export function formatMovieGenre(name: string): string {
  const trimmed = name.trim().replace(/\s+film$/i, "").trim();
  if (!trimmed) return "";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/** Up to `limit` distinct display names, keeping the API's order. */
export function movieCardGenres(genres: { name: string }[] | undefined, limit = 3): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const genre of genres ?? []) {
    const label = formatMovieGenre(genre.name);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    result.push(label);
    if (result.length === limit) break;
  }
  return result;
}
