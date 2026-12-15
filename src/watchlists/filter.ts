import { matcherEcosystems } from "../check/match";
import { isMinSeverity, type MinSeverity } from "../feed/query";
import { RELEASE_SCOPED } from "../ingest/osv";
import { checkWebhookUrl } from "./webhook-url";

// Input caps. They bound one stored row and, with plans.max_watchlists, the
// GET /v1/watchlists answer. The component count cap is plans.max_components.
export const MAX_NAME_CHARS = 100;
export const MAX_STRING_CHARS = 200;
export const MAX_ECOSYSTEMS = 20;
export const MAX_RUNTIMES = 10;
export const MAX_FILTER_BYTES = 65_536;
// The ecosystem names a watch list accepts (TCS-124): every name of the
// matcher's comparator map (OSV ecosystems and runtime names), minus the
// release-scoped bases (Alpine and Debian need a release suffix), plus the
// names of the settings row watchlists.extra_ecosystems (a comma list; no row
// means no extra name). No code constant holds the set.
export function knownEcosystems(extra: readonly string[]): ReadonlySet<string> {
  return new Set([...matcherEcosystems().filter((e) => !RELEASE_SCOPED.has(e)), ...extra]);
}

// The settings row watchlists.extra_ecosystems as a list: trimmed, no blanks.
export function parseEcosystemList(raw: string): string[] {
  return raw.split(",").map((s) => s.trim()).filter((s) => s !== "");
}

// The stored filter of one watch list (watchlists.filter_json).
export interface WatchlistFilter {
  ecosystems: string[];
  components: string[];
  // Runtime name -> version. The names join the ecosystem set (a runtime name
  // is an ecosystem); the version is stored, not range-matched.
  runtimes: Record<string, string>;
  min_severity: MinSeverity | null;
  exploited_only: boolean;
}

// How a list is delivered: polled (GET /:id/events) or POSTed to webhook_url.
export type DeliverySetting = { delivery: "poll"; webhook_url: null } | { delivery: "webhook"; webhook_url: string };

export type ParsedWatchlist = { ok: true; name: string; filter: WatchlistFilter; delivery: DeliverySetting } | { ok: false; error: string };

// Code fallback only. The live value is settings.webhooks.max_url_length.
export const FALLBACK_MAX_URL_LENGTH = 2048;

// Reads delivery and webhook_url. delivery is "poll" (the default when absent)
// or "webhook", exact case. webhook needs a URL that passes checkWebhookUrl,
// at most maxUrlLength characters. webhook_url without
// delivery "webhook" is an error, never dropped.
export function parseDelivery(b: Record<string, unknown>, maxUrlLength: number): { ok: true; value: DeliverySetting } | { ok: false; error: string } {
  const d = b.delivery === undefined ? "poll" : b.delivery;
  if (d !== "poll" && d !== "webhook") return { ok: false, error: "delivery must be poll or webhook" };
  if (d === "poll") {
    if (b.webhook_url !== undefined && b.webhook_url !== null) return { ok: false, error: "webhook_url is only for delivery webhook" };
    return { ok: true, value: { delivery: "poll", webhook_url: null } };
  }
  if (typeof b.webhook_url !== "string" || b.webhook_url.trim() === "") return { ok: false, error: "webhook_url is required for delivery webhook" };
  const raw = b.webhook_url.trim();
  if (raw.length > maxUrlLength) return { ok: false, error: `webhook_url must be at most ${maxUrlLength} characters` };
  // The SSRF rules (https, no user info, no IP literal, no localhost, Tocsin,
  // workers.dev or .internal host). The send path checks them again.
  const checked = checkWebhookUrl(raw);
  if (!checked.ok) return { ok: false, error: checked.reason };
  return { ok: true, value: { delivery: "webhook", webhook_url: raw } };
}

function stringList(v: unknown, field: string): string[] | string {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((s) => typeof s !== "string")) return `${field} must be an array of strings`;
  const list = [...new Set((v as string[]).map((s) => s.trim()).filter((s) => s !== ""))];
  if (list.some((s) => s.length > MAX_STRING_CHARS)) return `${field}: each value must be at most ${MAX_STRING_CHARS} characters`;
  return list;
}

function checkEcosystems(list: string[], extra: readonly string[]): string | null {
  if (list.length > MAX_ECOSYSTEMS) return `ecosystems: at most ${MAX_ECOSYSTEMS} values`;
  const known = knownEcosystems(extra);
  const unknown = list.find((e) => !known.has(e));
  if (unknown !== undefined) return `ecosystems: unknown value ${JSON.stringify(unknown)}; known: ${[...known].join(", ")}`;
  return null;
}

function parseRuntimes(v: unknown): Record<string, string> | string {
  const runtimes: Record<string, string> = {};
  if (v === undefined) return runtimes;
  const shape = "runtimes must be an object of runtime name to version";
  if (v === null || typeof v !== "object" || Array.isArray(v)) return shape;
  for (const [k, ver] of Object.entries(v)) {
    if (typeof ver !== "string") return shape;
    if (k.trim().length > MAX_STRING_CHARS || ver.trim().length > MAX_STRING_CHARS) {
      return `runtimes: each name and version must be at most ${MAX_STRING_CHARS} characters`;
    }
    if (k.trim() !== "") runtimes[k.trim()] = ver.trim();
  }
  if (Object.keys(runtimes).length > MAX_RUNTIMES) return `runtimes: at most ${MAX_RUNTIMES} entries`;
  return runtimes;
}

// Validates a POST /v1/watchlists body. Wrong types are an error, never
// dropped. Lists are trimmed, emptied of blanks and deduplicated.
// extraEcosystems is the settings row watchlists.extra_ecosystems as a list.
export function parseWatchlistBody(body: unknown, maxUrlLength: number = FALLBACK_MAX_URL_LENGTH, extraEcosystems: readonly string[] = []): ParsedWatchlist {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "body must be a JSON object" };
  const b = body as Record<string, unknown>;

  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (name === "") return { ok: false, error: "name must be a non-empty string" };
  if (name.length > MAX_NAME_CHARS) return { ok: false, error: `name must be at most ${MAX_NAME_CHARS} characters` };

  const ecosystems = stringList(b.ecosystems, "ecosystems");
  if (typeof ecosystems === "string") return { ok: false, error: ecosystems };
  const ecoError = checkEcosystems(ecosystems, extraEcosystems);
  if (ecoError) return { ok: false, error: ecoError };
  const components = stringList(b.components, "components");
  if (typeof components === "string") return { ok: false, error: components };

  const runtimes = parseRuntimes(b.runtimes);
  if (typeof runtimes === "string") return { ok: false, error: runtimes };

  let min_severity: MinSeverity | null = null;
  if (b.min_severity !== undefined && b.min_severity !== null) {
    if (!isMinSeverity(b.min_severity)) return { ok: false, error: "min_severity must be one of critical, high, medium, low" };
    min_severity = b.min_severity;
  }

  if (b.exploited_only !== undefined && typeof b.exploited_only !== "boolean") {
    return { ok: false, error: "exploited_only must be a boolean" };
  }

  const filter = { ecosystems, components, runtimes, min_severity, exploited_only: b.exploited_only === true };
  const bytes = new TextEncoder().encode(JSON.stringify(filter)).length;
  if (bytes > MAX_FILTER_BYTES) return { ok: false, error: `filter: at most ${MAX_FILTER_BYTES} bytes as JSON, got ${bytes}` };
  const delivery = parseDelivery(b, maxUrlLength);
  if (!delivery.ok) return delivery;
  return { ok: true, name, filter, delivery: delivery.value };
}
