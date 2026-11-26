import { CLIENT } from "./version.js";

export type VerificationFile = { path: string; content: string };

function contentTypeFor(path: string): string {
  if (path.endsWith(".xml")) return "application/xml; charset=utf-8";
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  return "text/plain; charset=utf-8";
}

/**
 * Serves every verification file onboard_site issued for the site: the
 * IndexNow key file, Google's google….html and BingSiteAuth.xml, read by site
 * key from Seolyticize and kept `revalidate` seconds (Next's fetch cache too).
 * Any other path answers 404. In Next's App Router, one file answers them all:
 *
 *   // app/[file]/route.ts
 *   export const { GET } = seolyticizeVerificationRoute({ siteKey: "…" });
 *
 * A root-level dynamic segment cannot sit beside another one (an
 * app/[slug]/page.tsx); then re-export the same GET from static folders named
 * after each file, such as app/BingSiteAuth.xml/route.ts.
 */
export function seolyticizeVerificationRoute(options: {
  siteKey: string;
  baseUrl?: string;
  /** Seconds a fetched list is kept. Default 300. */
  revalidate?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): { GET: (request: Request) => Promise<Response> } {
  const base = (options.baseUrl ?? "https://seolyticize.com").replace(/\/$/, "");
  const ttl = (options.revalidate ?? 300) * 1000;
  const now = options.now ?? Date.now;
  let kept: { files: VerificationFile[]; until: number } | null = null;

  const load = async (): Promise<VerificationFile[] | null> => {
    if (kept && kept.until > now()) return kept.files;
    try {
      const response = await (options.fetchImpl ?? fetch)(
        `${base}/api/verification-files?k=${encodeURIComponent(options.siteKey)}`,
        {
          headers: { "x-seolyticize-client": CLIENT },
          // Next's data cache; other runtimes ignore it.
          next: { revalidate: ttl / 1000 },
        } as RequestInit,
      );
      if (!response.ok) throw new Error(String(response.status));
      const body = (await response.json()) as { files?: VerificationFile[] };
      kept = { files: body.files ?? [], until: now() + ttl };
    } catch {
      // Seolyticize unreachable: the last list keeps answering, so a proof never goes missing.
      if (!kept) return null;
    }
    return kept.files;
  };

  return {
    GET: async (request) => {
      const path = new URL(request.url).pathname;
      const files = options.siteKey ? await load() : [];
      if (files === null) return new Response("Try again shortly.", { status: 503 });
      const file = files.find((entry) => entry.path === path);
      if (!file) return new Response("Not found.", { status: 404 });
      return new Response(file.content, {
        headers: {
          "content-type": contentTypeFor(file.path),
          "cache-control": "public, max-age=300",
        },
      });
    },
  };
}

/**
 * The names verification files take at the site root: an IndexNow key file
 * (8 to 128 letters, digits or dashes, .txt), Google's google….html and
 * BingSiteAuth.xml. robots.txt, ads.txt and the like are too short to match.
 */
export const VERIFICATION_PATH =
  /^\/(?:[A-Za-z0-9-]{8,128}\.txt|google[A-Za-z0-9]+\.html|BingSiteAuth\.xml)$/;

/**
 * seolyticizeVerificationRoute as middleware, for an app whose root already
 * has a dynamic segment (app/[username]): it answers the verification files
 * before the app's routes, with no folder per file. Resolves undefined for
 * every other path, and for a file of that shape Seolyticize did not issue,
 * so the app answers those itself.
 *
 *   // middleware.ts
 *   export const middleware = seolyticizeMiddleware({ siteKey: "…" });
 *   export const config = { matcher: ["/:file(BingSiteAuth\\.xml|google\\w+\\.html|[\\w-]+\\.txt)"] };
 *
 * Inside middleware of your own: `const proof = await verify(request); if (proof) return proof;`.
 */
export function seolyticizeMiddleware(
  options: Parameters<typeof seolyticizeVerificationRoute>[0],
): (request: Request) => Promise<Response | undefined> {
  const { GET } = seolyticizeVerificationRoute(options);
  return async (request) => {
    if (!VERIFICATION_PATH.test(new URL(request.url).pathname)) return undefined;
    const answer = await GET(request);
    return answer.status === 404 ? undefined : answer;
  };
}
