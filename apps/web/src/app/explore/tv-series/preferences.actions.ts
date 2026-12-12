"use server";
import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { httpClient } from "../../../lib/httpClient";
import { getActiveLanguage } from "../../../lib/lang";
import { getDictionary } from "../../../dictionaries";
import type { TvPreferences } from "../../../lib/tvPreferences";
export type TvPreferenceActionResult = { preferences?: TvPreferences; error?: string; conflict?: boolean };
async function send(id: number, field: "rating" | "note" | "saved", value: number | string | boolean | null, expectedVersion: number): Promise<TvPreferenceActionResult> {
  const dict = getDictionary(await getActiveLanguage());
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) return { error: dict.tv_err_unavailable };
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0 || expectedVersion > 2147483646) return { error: dict.tv_err_reload };
  const token = (await cookies()).get("session_token")?.value;
  if (!token) return { error: dict.tv_err_sign_in };
  const headers = { Authorization: `Bearer ${token}` };
  try {
    const response = await httpClient.put(`/api/tv-series/${id}/preferences/${field}`, { [field]: value, expectedVersion }, { headers });
    if (response.ok) {
      const preferences = await response.json() as TvPreferences;
      revalidatePath("/profile/[username]", "layout");
      return { preferences };
    }
    if (response.status === 409) {
      const latest = await httpClient.get(`/api/tv-series/${id}/preferences`, { headers, cache: "no-store" });
      if (field === "saved") {
        if (!latest.ok) return { error: dict.tv_err_conflict_list_reload_failed };
        return { error: dict.tv_err_conflict_list, conflict: true, preferences: await latest.json() as TvPreferences };
      }
      if (field === "rating") {
        if (!latest.ok) return { error: dict.tv_err_conflict_rating_reload_failed };
        return { error: dict.tv_err_conflict_rating, conflict: true, preferences: await latest.json() as TvPreferences };
      }
      if (!latest.ok) return { error: dict.tv_err_conflict_reload_failed.replace("{field}", dict.tv_err_field_note) };
      return { error: dict.tv_err_conflict.replace("{field}", dict.tv_err_field_note),
        conflict: true, preferences: await latest.json() as TvPreferences };
    }
    if (response.status === 401) return { error: dict.tv_err_sign_in };
    if (response.status === 404) return { error: dict.tv_err_unavailable };
    if (response.status === 400) {
      const errors = { rating: dict.tv_err_rating_range, note: dict.tv_err_note_length, saved: dict.tv_err_saved_choice };
      return { error: errors[field] };
    }
    return { error: field === "note" ? dict.tv_err_unconfirmed : dict.tv_err_unconfirmed_change };
  } catch {
    return { error: field === "note" ? dict.tv_err_unreachable : dict.tv_err_unreachable_retry };
  }
}
export async function setTvPersonalRating(id: number, rating: number | null, expectedVersion: number): Promise<TvPreferenceActionResult> {
  if (rating !== null && (!Number.isInteger(rating) || rating < 1 || rating > 10)) return { error: getDictionary(await getActiveLanguage()).tv_err_rating_range };
  return send(id, "rating", rating, expectedVersion);
}
export async function setTvPersonalNote(id: number, note: string | null, expectedVersion: number): Promise<TvPreferenceActionResult> {
  if (note !== null && (typeof note !== "string" || note.length > 2000)) return { error: getDictionary(await getActiveLanguage()).tv_err_note_length };
  return send(id, "note", note?.trim() || null, expectedVersion);
}
export async function setTvSaved(id: number, saved: boolean, expectedVersion: number): Promise<TvPreferenceActionResult> {
  if (typeof saved !== "boolean") return { error: getDictionary(await getActiveLanguage()).tv_err_saved_choice };
  return send(id, "saved", saved, expectedVersion);
}
