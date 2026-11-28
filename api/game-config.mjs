import { DEFAULT_CONFIG } from "../docs/catalog.mjs";

export function GET() {
  return Response.json(DEFAULT_CONFIG, {
    headers: { "Cache-Control": "public, max-age=0, s-maxage=60, stale-while-revalidate=300" },
  });
}
