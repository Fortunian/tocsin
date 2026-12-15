// TCS-126: the text of one alert mail. Pure and deterministic: the same input
// gives the same bytes. No LLM, no model output, so no De-AI wrapper. Every
// value comes from the stored advisory (doc_json) or the stored affected items
// of a lockfile list (deliveries.affected_json), CLAUDE.md rule 10.
import type { AffectedItem } from "../check/run";
import type { Advisory, SeverityLabel } from "../schema/advisory";
import type { WatchlistFilter } from "../watchlists/filter";

export interface AlertItem {
  doc: Advisory;
  // The affected items of a lockfile list row; null for a filter list row.
  affected: AffectedItem[] | null;
}

export interface AlertEmailInput {
  list: { id: string; name: string; filter: WatchlistFilter };
  items: AlertItem[];
  // Origin for the advisory and unsubscribe links (settings.mail.unsubscribe_base_url).
  baseUrl: string;
  unsubscribeToken: string;
}

export interface AlertEmail {
  subject: string;
  text: string;
}

const RANK: Record<SeverityLabel, number> = { critical: 4, high: 3, medium: 2, low: 1, unknown: 0 };

// One line, no control characters: a stored value never starts a new mail
// header or a fake line in the body.
function oneLine(s: string): string {
  return s
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
}

function uniq(xs: string[]): string[] {
  return [...new Set(xs)];
}

function rank(doc: Advisory): number {
  return RANK[doc.severity.label] ?? 0;
}

function block(item: AlertItem, filter: WatchlistFilter, baseUrl: string): string[] {
  const { doc, affected } = item;
  const deps = affected ?? [];
  const pkg = deps.length ? uniq(deps.map((a) => `${a.dependency.ecosystem}/${a.dependency.name}`)).join(", ") : `${doc.ecosystem}/${doc.component}`;
  const versions = deps.length ? uniq(deps.map((a) => a.dependency.version)) : filter.runtimes?.[doc.ecosystem] ? [filter.runtimes[doc.ecosystem]] : [];
  const fixedFromItems = uniq(deps.flatMap((a) => (a.fixed_in ? [a.fixed_in] : [])));
  const fixed = fixedFromItems.length ? fixedFromItems : doc.fixed_versions;
  const score = typeof doc.severity.score === "number" ? ` (${doc.severity.score})` : "";
  const exploited = doc.exploited || deps.some((a) => a.exploited);
  const source = doc.sources.find((s) => s.url)?.url;
  const lines = [
    `* ${oneLine(pkg)}`,
    `  your version: ${versions.length ? oneLine(versions.join(", ")) : "not given"}`,
    `  fixed in: ${fixed.length ? oneLine(fixed.join(", ")) : "no fixed version listed"}`,
    `  severity: ${doc.severity.label}${score}`,
    `  exploited: ${exploited ? "yes" : "no"}`,
  ];
  if (source) lines.push(`  source: ${oneLine(source)}`);
  lines.push(`  advisory: ${baseUrl}/advisories/${encodeURIComponent(doc.id)}`);
  return lines;
}

// TCS-139 item 6: the one unsubscribe URL. The body link and the
// List-Unsubscribe header both use it, so a one-click POST from the mail
// client reaches the same signed POST /v1/unsubscribe as the link.
export function unsubscribeUrl(baseUrl: string, listId: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/v1/unsubscribe?list=${encodeURIComponent(listId)}&token=${encodeURIComponent(token)}`;
}

export function renderAlertEmail(input: AlertEmailInput): AlertEmail {
  const baseUrl = input.baseUrl.replace(/\/+$/, "");
  const name = oneLine(input.list.name);
  // Worst severity first, then advisory id: the order never depends on the
  // order the rows were claimed in.
  const items = [...input.items].sort((a, b) => rank(b.doc) - rank(a.doc) || (a.doc.id < b.doc.id ? -1 : a.doc.id > b.doc.id ? 1 : 0));
  const n = items.length;
  const worst = items.length ? items[0].doc.severity.label : "unknown";
  const subject = `Tocsin: ${n} new ${n === 1 ? "advisory" : "advisories"} for "${name}", worst: ${worst}`;

  const unsubscribe = unsubscribeUrl(baseUrl, input.list.id, input.unsubscribeToken);
  const lines: string[] = [`${n} new ${n === 1 ? "advisory matches" : "advisories match"} your watch list "${name}".`, ""];
  for (const item of items) lines.push(...block(item, input.list.filter, baseUrl), "");
  lines.push(
    "--",
    `You get this mail because watch list "${name}" (${oneLine(input.list.id)}) has email delivery on.`,
    "It goes to the confirmed email of the API key that owns the list.",
    `Stop these emails: ${unsubscribe}`,
    "",
  );
  return { subject, text: lines.join("\n") };
}
