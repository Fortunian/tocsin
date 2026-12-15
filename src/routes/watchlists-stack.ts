// POST /v1/watchlists/:id/stack (TCS-125): store a list's dependency set from
// a stack (server products plus an optional OS package list) and answer the
// /v1/check result for it, with every unknown product in unresolved[]. An
// unresolved item is never reported clean. The replace is one transaction, as
// the lockfile upload (src/routes/watchlists.ts): the old set, the new set,
// the list's count and check cursor, the min_severity default and the match
// lane rewind. The route is mounted under the watch list router, so the key
// and rate limit middleware already ran.
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { OS_NAMES, parseOsPackages, type OsName } from "../check/parsers/os-packages";
import { LockfileParseError } from "../check/parsers/types";
import type { Dependency } from "../check/match";
import { PRODUCT_ECOSYSTEM, resolveProducts } from "../check/product";
import { runCheck } from "../check/run";
import { jsonUtf8 } from "../lib/http";
import { getSettingInt } from "../lib/settings";
import type { AuthEnv } from "../middleware/auth";
import {
  DEPENDENCY_DELETE_SQL,
  DEPENDENCY_INSERT_SQL,
  DEPENDENCY_LIST_UPDATE_SQL,
  FALLBACK_DEPENDENCY_INSERT_CHUNK,
  MATCH_REWIND_SQL,
  dependencyRow,
} from "../watchlists/dependencies";
import { FALLBACK_STACK_MAX_LINE_CHARS, StackParseError, parseStackJson, parseStackYaml, type Stack, type StackItem } from "../watchlists/stack";

export const STACK_FILE = "tocsin.stack.yml";
export const STACK_SOURCE = "stack";

// A list with no stored dependency and no min_severity of its own gets
// "high" on its first stack upload. Same batch as the replace; runs before
// the replace, so dependency_count is still the old count.
export const STACK_MIN_SEVERITY_SQL = `UPDATE watchlists SET filter_json = json_set(filter_json, '$.min_severity', 'high')
  WHERE id = ?1 AND key_id = ?2 AND dependency_count = 0 AND json_extract(filter_json, '$.min_severity') IS NULL`;

type Ctx = Context<AuthEnv>;
const answer = (c: Ctx, body: unknown, status: ContentfulStatusCode = 200) => jsonUtf8(c, body, status, { "Cache-Control": "no-store" });

async function readStack(c: Ctx, maxLine: number): Promise<Stack> {
  const type = (c.req.header("Content-Type") ?? "").toLowerCase();
  if (type.startsWith("multipart/form-data")) {
    let form: FormData;
    try {
      form = await c.req.raw.formData();
    } catch {
      throw new StackParseError("invalid multipart body");
    }
    const v = form.get(STACK_FILE);
    if (v === null) throw new StackParseError(`the form needs one field named ${STACK_FILE}`);
    return parseStackYaml(typeof v === "string" ? v : await v.text(), maxLine);
  }
  if (type.startsWith("application/json")) {
    let body: unknown;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      throw new StackParseError("invalid JSON");
    }
    return parseStackJson(body);
  }
  if (type.startsWith("application/yaml") || type.startsWith("text/")) return parseStackYaml(await c.req.text(), maxLine);
  throw new StackParseError("send JSON { items, os? } or a tocsin.stack.yml upload");
}

// "debian 12" -> Debian:12 packages; any other OS is out of scope (TCS-38 covers
// Debian and Alpine only), so its lines come back unresolved, never clean. A
// line the parser skips (not a package line, a dpkg -l binary name) is
// unresolved with the parser's reason and goes to runCheck as a skip (TCS-140).
type OsUnresolved = StackItem & { reason?: string };
function osDependencies(os: Stack["os"]): { deps: Dependency[]; unresolved: OsUnresolved[]; skipped: object[] } {
  if (!os) return { deps: [], unresolved: [], skipped: [] };
  const [name, ...rest] = os.release.trim().split(/\s+/);
  const osName = name?.toLowerCase() as OsName;
  if (!OS_NAMES.includes(osName) || rest.length === 0) {
    return { deps: [], unresolved: os.packages.map((p) => ({ product: `os:${os.release}`, version: p })), skipped: [] };
  }
  try {
    const parsed = parseOsPackages(osName, rest.join(" "), os.packages.join("\n"));
    return {
      deps: parsed.dependencies,
      unresolved: parsed.skipped.map((s) => ({ product: `os:${os.release}`, version: s.raw, reason: s.reason })),
      // Same shape as POST /v1/check gives an os_packages skip (src/routes/check.ts).
      skipped: parsed.skipped.map((s) => ({ file: "os_packages", ...s })),
    };
  } catch (err) {
    if (err instanceof LockfileParseError) throw new StackParseError(err.message);
    throw err;
  }
}

export async function stackUpload(c: Ctx): Promise<Response> {
  const id = c.req.param("id")!;
  const { id: keyId, limits } = c.var.apiKey;
  const [owned, maxLineRaw] = await Promise.all([
    c.env.DB.prepare("SELECT 1 AS x FROM watchlists WHERE id = ? AND key_id = ?").bind(id, keyId).first(),
    getSettingInt(c.env.DB, "watchlists.stack_max_line_chars", FALLBACK_STACK_MAX_LINE_CHARS),
  ]);
  if (!owned) return answer(c, { error: "not found" }, 404);
  const maxLine = maxLineRaw > 0 ? maxLineRaw : FALLBACK_STACK_MAX_LINE_CHARS;

  let stack: Stack;
  let os: ReturnType<typeof osDependencies>;
  try {
    stack = await readStack(c, maxLine);
    os = osDependencies(stack.os);
  } catch (err) {
    if (err instanceof StackParseError) return answer(c, { error: err.message }, 400);
    throw err;
  }
  if (limits.max_stack_items === null) {
    // Fail closed: a plan row with no limit gets no limit from a code constant.
    console.error(JSON.stringify({ lane: "watchlists", err: "plans.max_stack_items is NULL", key_id: keyId }));
    return answer(c, { error: "internal error" }, 500);
  }
  const count = stack.items.length + os.deps.length;
  if (count > limits.max_stack_items) return answer(c, { error: "stack item limit reached", max_stack_items: limits.max_stack_items, items: count }, 413);

  const products: Dependency[] = stack.items.map((i) => ({ ecosystem: PRODUCT_ECOSYSTEM, name: i.product, version: i.version }));
  const resolved = await resolveProducts(c.env.DB, products);
  // A version the catalog comparator cannot read is unresolved and not stored,
  // as an unknown product (TCS-140). A stripped version is stored stripped.
  const unresolved: Array<StackItem & { reason?: string }> = [
    ...resolved.unknown.map((d) => ({ product: d.name, version: d.version })),
    ...resolved.invalid.map((d) => ({ product: d.name, version: d.version, reason: "invalid_version" })),
    ...os.unresolved,
  ];
  // Stored by catalog id, so an alias rename never orphans a row.
  const deps = [...resolved.deps.map(({ ecosystem, name, version }) => ({ ecosystem, name, version })), ...os.deps];
  if (deps.length === 0) return answer(c, { error: "no known product in the stack", unresolved }, 400);

  const [result, chunkRaw] = await Promise.all([
    runCheck(c.env.DB, deps, os.skipped),
    getSettingInt(c.env.DB, "webhooks.dependency_insert_chunk", FALLBACK_DEPENDENCY_INSERT_CHUNK),
  ]);
  const chunk = chunkRaw > 0 ? chunkRaw : FALLBACK_DEPENDENCY_INSERT_CHUNK;
  const rows = deps.map((d) => [...dependencyRow(d), STACK_SOURCE]);
  const now = new Date().toISOString();
  const db = c.env.DB;
  const stmts = [db.prepare(STACK_MIN_SEVERITY_SQL).bind(id, keyId), db.prepare(DEPENDENCY_DELETE_SQL).bind(id, keyId)];
  for (let i = 0; i < rows.length; i += chunk) stmts.push(db.prepare(DEPENDENCY_INSERT_SQL).bind(id, keyId, JSON.stringify(rows.slice(i, i + chunk))));
  stmts.push(db.prepare(DEPENDENCY_LIST_UPDATE_SQL).bind(id, keyId, result.feed_cursor, now));
  stmts.push(db.prepare(MATCH_REWIND_SQL).bind(result.feed_cursor, now));
  const res = await db.batch(stmts);
  // The list was deleted after the ownership read: every statement wrote nothing.
  if (res[res.length - 2].meta.changes === 0) return answer(c, { error: "not found" }, 404);
  const stored = res.slice(2, -2).reduce((n, r) => n + r.meta.changes, 0);
  return answer(c, { watchlist_id: id, items: stored, unresolved, ...result });
}
