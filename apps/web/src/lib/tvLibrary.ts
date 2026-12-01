import { cache } from "react";
import { cookies } from "next/headers";
import { httpClient } from "./httpClient";
import type { ProfileUser } from "./profileLibrary";

export interface ProfileTvSeries {
  id: number;
  title: string;
  premiered: string | null;
  ended: string | null;
  status: string | null;
  rating: number | null;
  saved: boolean;
}
export interface TvLibrary {
  user: ProfileUser;
  isOwner: boolean;
  summary: { seriesCount: number; savedSeriesCount: number; ratedSeriesCount: number; averageRating: number | null };
  series: ProfileTvSeries[];
}
export type TvLibraryResult = { kind: "ok"; data: TvLibrary } | { kind: "private"; signedIn: boolean } | { kind: "not_found" };

export const getTvLibrary = cache(async (username: string): Promise<TvLibraryResult> => {
  const token = (await cookies()).get("session_token")?.value;
  const response = await httpClient.get(`/api/tv-series/users/${encodeURIComponent(username)}/library`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  if (response.ok) return { kind: "ok", data: await response.json() };
  if (response.status === 401) return { kind: "private", signedIn: false };
  if (response.status === 403) return { kind: "private", signedIn: true };
  if (response.status === 404) return { kind: "not_found" };
  throw new Error(`TV library fetch failed: ${response.status}`);
});
