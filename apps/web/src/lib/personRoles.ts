import { getDictionary, type Dictionary } from "../dictionaries";

const ROLE_KEYS: Record<string, keyof Dictionary> = {
  cast: "person_role_cast", director: "person_role_director", producer: "person_role_producer",
  writer: "person_role_writer", executive_producer: "person_role_executive_producer", creator: "person_role_creator",
};

/**
 * Label for a credit role. Roles arrive either as snake_case keys ("executive_producer") or as
 * TVmaze crew types ("Executive Producer"); unknown roles pass through unchanged.
 */
export function personRoleLabel(role: string, lang = "en"): string {
  const key = role.trim().toLowerCase().replace(/\s+/g, "_");
  return Object.hasOwn(ROLE_KEYS, key) ? getDictionary(lang)[ROLE_KEYS[key]] : role;
}
