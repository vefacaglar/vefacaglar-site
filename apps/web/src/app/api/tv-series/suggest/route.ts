import { NextResponse, type NextRequest } from "next/server";
import { httpClient } from "../../../../lib/httpClient";
import { movieSuggestTerm } from "../../../../lib/movieSearch";

export const dynamic = "force-dynamic";
export async function GET(request: NextRequest) {
  const term = movieSuggestTerm(request.nextUrl.searchParams.get("q"));
  if (!term) return NextResponse.json({ items: [] });
  try {
    const params = new URLSearchParams({ q: term, limit: "8" });
    const [response, peopleResponse] = await Promise.all([
      httpClient.get(`/api/tv-series?${params}`, { signal: request.signal }),
      httpClient.get(`/api/tv-series/people?${params}`, { signal: request.signal }).catch(() => null),
    ]);
    if (!response.ok) return NextResponse.json({ items: [] }, { status: 502 });
    const data = await response.json();
    const people = peopleResponse?.ok ? await peopleResponse.json() : null;
    return NextResponse.json({ items: data.items, people: people?.items ?? [] }, { headers: { "Cache-Control": "public, max-age=60" } });
  } catch {
    return NextResponse.json({ items: [] }, { status: 502 });
  }
}
