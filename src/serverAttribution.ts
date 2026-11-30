/**
 * Sign-ups and Stripe purchases credited to their visit, in one call each.
 * Keys come from SEOLYTICIZE_SITE_KEY and SEOLYTICIZE_SERVER_COLLECT_KEY
 * unless passed; the logic is the SDK's (one implementation for every package).
 */
import {
  checkoutMetadata,
  createCollector,
  headersOf,
  hashUserId,
  recordStripeEvent as sdkRecordStripeEvent,
  reportSignup as sdkReportSignup,
  type Collector,
  type CollectorOptions,
  type RequestLike,
  type StripeEventLike,
  type TrackResult,
} from "@seolyticize/sdk";
import { CLIENT } from "./version.js";

export type ReportOptions = Partial<CollectorOptions>;

/**
 * Whether the server may report this visitor, as the tag's consent option:
 * "cookiemunch" follows the statistics category of Cookie Munch's CookieMunch
 * cookie, "cookiemunch:<category>" another (custom ones included); a boolean
 * is your own decision. Left out: always.
 */
export type ServerConsent = boolean | "cookiemunch" | `cookiemunch:${string}`;

const DECISION_FIELDS = {
  preferences: "boolean",
  statistics: "boolean",
  marketing: "boolean",
  method: "string",
  stamp: "string",
  ver: "number",
  utc: "number",
  region: "string",
} as const;

/**
 * The CookieMunch cookie's decision for a category (cookiemunch.net/docs/consent-cookie):
 * URL-encoded or plain JSON; a value missing any decision field is no consent.
 * shortcut: reads only the site-wide CookieMunch cookie, not a cookie.path-scoped one or Cookiebot's relaxed literal; use readConsent from @cookiemunch/sdk/consent and pass a boolean for those.
 */
export function cookieMunchConsent(
  request: RequestLike,
  category = "statistics",
): boolean {
  const cookies = headersOf(request.headers).get("cookie") ?? "";
  const raw = cookies
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("CookieMunch="))
    ?.slice("CookieMunch=".length);
  if (!raw) return false;
  let state: Record<string, unknown>;
  try {
    state = JSON.parse(raw.trim().startsWith("{") ? raw : decodeURIComponent(raw));
  } catch {
    return false;
  }
  if (!state || typeof state !== "object") return false;
  for (const [field, type] of Object.entries(DECISION_FIELDS)) {
    if (typeof state[field] !== type) return false;
  }
  if (category in DECISION_FIELDS) return state[category] === true;
  const custom = state.custom as Record<string, unknown> | undefined;
  return custom?.[category] === true;
}

function consented(request: RequestLike, consent: ServerConsent | undefined): boolean {
  if (consent === undefined || typeof consent === "boolean") return consent !== false;
  return cookieMunchConsent(request, consent.split(":")[1] || "statistics");
}

let warnedNoKeys = false;

/** A collector from the options, or the environment; null (said once) without keys. */
function collectorFrom(
  options: ReportOptions,
): { collector: Collector; siteKey: string } | null {
  const siteKey = options.siteKey ?? process.env.SEOLYTICIZE_SITE_KEY;
  const serverKey = options.serverKey ?? process.env.SEOLYTICIZE_SERVER_COLLECT_KEY;
  if (!siteKey || !serverKey) {
    if (!warnedNoKeys) {
      warnedNoKeys = true;
      console.warn(
        "[seolyticize] SEOLYTICIZE_SITE_KEY and SEOLYTICIZE_SERVER_COLLECT_KEY are not set: nothing is reported.",
      );
    }
    return null;
  }
  return {
    collector: createCollector({ client: CLIENT, ...options, siteKey, serverKey }),
    siteKey,
  };
}

/**
 * Reports a sign-up for the visitor behind this request (a web Request, or
 * { url, headers, ip } from Fastify, Express or any Node server: its address, user
 * agent and page, or the page's seolyticize("visit") token in an
 * X-Seolyticize-Visit header) and resolves with the visit token, to keep with
 * the account if later events should be credited to it. userId is sent only
 * as a salted SHA-256 (hashUserId); leave it out without the user's consent.
 * Never rejects.
 *
 *   await reportSignup(request, { userId: claims.sub });
 */
export async function reportSignup(
  request: RequestLike,
  options: ReportOptions & {
    userId?: string | undefined;
    props?: Record<string, string | number | boolean> | undefined;
    consent?: ServerConsent | undefined;
  } = {},
): Promise<string | null> {
  const { userId, props, consent, ...rest } = options;
  if (!consented(request, consent)) return null;
  const found = collectorFrom(rest);
  if (!found) return null;
  const uid = userId ? await hashUserId(found.siteKey, userId) : undefined;
  return sdkReportSignup(found.collector, request, { uid, props });
}

/**
 * { seolyticize_site, seolyticize_visit } for the visitor behind this request,
 * to spread into stripe.checkout.sessions.create({ metadata }). Without
 * consent (as reportSignup's) only seolyticize_site, and nothing is sent.
 */
export async function seolyticizeCheckoutMetadata(
  request: RequestLike,
  options: ReportOptions & { consent?: ServerConsent | undefined } = {},
): Promise<Record<string, string>> {
  const { consent, ...rest } = options;
  const found = collectorFrom(rest);
  if (!found) return {};
  if (!consented(request, consent)) return { seolyticize_site: found.siteKey };
  return checkoutMetadata(found.collector, request, { siteKey: found.siteKey });
}

/**
 * Call with every event your Stripe webhook verified: a paid
 * checkout.session.completed becomes a Purchase (amount_total in minor units,
 * the currency as is, the session id as orderId) credited to the visit in its
 * metadata, or unattributed without one. Null for any other event, and for a
 * session another site's seolyticizeCheckoutMetadata marked. On a Stripe
 * account other products share, pass onlyWithMetadata: true so a session
 * without this site's marker is ignored too.
 */
export async function recordStripeEvent(
  event: StripeEventLike,
  options: ReportOptions & { onlyWithMetadata?: boolean | undefined } = {},
): Promise<TrackResult | null> {
  const { onlyWithMetadata, ...rest } = options;
  const found = collectorFrom(rest);
  return found
    ? sdkRecordStripeEvent(found.collector, event, {
        siteKey: found.siteKey,
        onlyWithMetadata,
      })
    : null;
}
