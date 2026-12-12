// Client-safe parsing for mixed TV title and person suggestions.
import { personRoleLabel } from "./personRoles";
export type TvSearchOption = { key: string; href: string; title: string; detail: string };
export function parseTvSuggestions(data: unknown, lang = "en"): TvSearchOption[] {
  if (!data || typeof data !== "object") return [];
  const response = data as { items?: unknown; people?: unknown };
  const people = Array.isArray(response.people) ? response.people.flatMap((value: unknown): TvSearchOption[] => {
    if (!value || typeof value !== "object") return [];
    const person = value as { id?: unknown; name?: unknown; roles?: unknown };
    if (typeof person.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(person.id)
      || typeof person.name !== "string" || !Array.isArray(person.roles) || !person.roles.every((role: unknown) => typeof role === "string")) return [];
    return [{ key: `p:${person.id}`, href: `/explore/people/${person.id}`, title: person.name,
      detail: person.roles.map((role: string) => personRoleLabel(role, lang)).join(" · ") }];
  }) : [];
  const series = Array.isArray(response.items) ? response.items.flatMap((value: unknown): TvSearchOption[] => {
    if (!value || typeof value !== "object") return [];
    const item = value as { id?: unknown; title?: unknown; premiered?: unknown };
    if (typeof item.id !== "number" || !Number.isSafeInteger(item.id) || item.id <= 0 || typeof item.title !== "string") return [];
    return [{ key: `s:${item.id}`, href: `/explore/tv-series/${item.id}`, title: item.title,
      detail: typeof item.premiered === "string" ? item.premiered.slice(0,4) : "" }];
  }) : [];
  return [...people,...series];
}
