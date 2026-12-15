// `tocsin stack detect | check | watch` (TCS-125). detect runs each probe
// command, reads its version with a pure parser and writes tocsin.stack.yml.
// check sends the file's items to POST /v1/check as product dependencies.
// watch makes a webhook watch list and uploads the file to it. An item the
// catalog does not know is unresolved: it is printed and the exit is 3, never
// a clean 0.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Api, describeFailure } from "./api.js";
import type { Io } from "./io.js";

export const STACK_FILE = "tocsin.stack.yml";
const PROBE_TIMEOUT_MS = 5_000;

export interface StackItem {
  product: string;
  version: string;
}
export interface Stack {
  items: StackItem[];
}

export interface Probe {
  product: string;
  command: string;
  args: string[];
  /** The version in the command's stdout + stderr, or null. */
  parse(text: string): string | null;
}

const first = (re: RegExp) => (text: string) => re.exec(text)?.[1] ?? null;

/** One probe per product the catalog names; product is a catalog alias. */
export const PROBES: Probe[] = [
  { product: "nginx", command: "nginx", args: ["-v"], parse: first(/nginx\/(\d+\.\d+\.\d+)/) },
  { product: "postgresql", command: "postgres", args: ["--version"], parse: first(/PostgreSQL\)\s+(\d+(?:\.\d+)+)/) },
  { product: "redis", command: "redis-server", args: ["--version"], parse: first(/\bv=(\d+\.\d+\.\d+)/) },
  { product: "openssl", command: "openssl", args: ["version"], parse: first(/^OpenSSL\s+(\d+\.\d+\.\d+)/m) },
  { product: "openssh", command: "ssh", args: ["-V"], parse: first(/OpenSSH_(\d+\.\d+)/) },
  { product: "haproxy", command: "haproxy", args: ["-v"], parse: first(/HAProxy version (\d+\.\d+\.\d+)/) },
  { product: "mysql", command: "mysqld", args: ["--version"], parse: first(/\bVer\s+(\d+\.\d+\.\d+)/) },
  { product: "moby", command: "docker", args: ["--version"], parse: first(/Docker version (\d+\.\d+\.\d+)/) },
];

const quote = (s: string) => JSON.stringify(s);

/** The tocsin.stack.yml text of a stack. */
export function renderStackYaml(s: Stack): string {
  const lines = ["# Written by tocsin stack detect. Edit freely; one product and version per item.", "items:"];
  for (const i of s.items) lines.push(`  - product: ${quote(i.product)}`, `    version: ${quote(i.version)}`);
  return lines.join("\n") + "\n";
}

const unquote = (v: string) => {
  const t = v.trim();
  return t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'"))) ? t.slice(1, -1) : t;
};

/** Read the items of tocsin.stack.yml. Throws on any other shape (the server reader is stricter and has the os section). */
export function parseStackYaml(text: string): Stack {
  const items: StackItem[] = [];
  let inItems = false;
  let cur: Partial<StackItem> | null = null;
  const flush = () => {
    if (!cur) return;
    if (!cur.product || !cur.version) throw new Error("an item needs product and version");
    items.push({ product: cur.product, version: cur.version });
    cur = null;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trimEnd();
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      flush();
      inItems = line === "items:";
      if (!inItems && line !== "os:") throw new Error(`unexpected line: ${line}`);
      continue;
    }
    if (!inItems) continue;
    let kv = line.trim();
    if (kv.startsWith("- ")) {
      flush();
      cur = {};
      kv = kv.slice(2);
    } else if (!cur) throw new Error(`unexpected line: ${line}`);
    const m = /^(product|version):\s*(.+)$/.exec(kv);
    if (!m) throw new Error(`unexpected line: ${line}`);
    cur![m[1] as keyof StackItem] = unquote(m[2]);
  }
  flush();
  return { items };
}

async function readStack(io: Io): Promise<Stack | null> {
  let text: string;
  try {
    text = await readFile(join(io.cwd, STACK_FILE), "utf8");
  } catch {
    io.err(`tocsin stack: no ${STACK_FILE} here; run tocsin stack detect first`);
    return null;
  }
  try {
    return parseStackYaml(text);
  } catch (e) {
    io.err(`tocsin stack: ${STACK_FILE}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

async function detect(io: Io): Promise<number> {
  const found = await Promise.all(
    PROBES.map(async (p) => {
      const r = await io.exec(p.command, p.args, PROBE_TIMEOUT_MS);
      return r.code === 0 ? p.parse(`${r.stdout}\n${r.stderr}`) : null;
    }),
  );
  const items = PROBES.flatMap((p, i) => (found[i] ? [{ product: p.product, version: found[i]! }] : []));
  await writeFile(join(io.cwd, STACK_FILE), renderStackYaml({ items }));
  io.out(`wrote ${STACK_FILE}: ${items.length} products (${items.map((i) => `${i.product} ${i.version}`).join(", ") || "none found"})`);
  return 0;
}

interface CheckAnswer {
  checked: number;
  affected: Array<{ dependency?: { name?: string; version?: string }; advisory_id?: string; severity?: string; action?: string }>;
  skipped: Array<{ dependency?: { name?: string; version?: string }; reason?: string }>;
}

const isCheckAnswer = (b: unknown): b is CheckAnswer =>
  typeof b === "object" && b !== null && Array.isArray((b as CheckAnswer).affected) && Array.isArray((b as CheckAnswer).skipped);

async function check(io: Io, values: Record<string, unknown>): Promise<number> {
  const stack = await readStack(io);
  if (!stack) return 2;
  const api = new Api(io);
  const r = await api.checkDependencies(stack.items.map((i) => ({ ecosystem: "product", name: i.product, version: i.version })));
  if (!r.ok || !isCheckAnswer(r.body)) {
    io.err(`tocsin stack check: ${describeFailure(r)}`);
    return 3;
  }
  const body = r.body;
  if (values.json) io.out(JSON.stringify(body));
  else {
    for (const a of body.affected) io.out(`${a.dependency?.name} ${a.dependency?.version}: ${a.severity ?? "unknown"} ${a.advisory_id ?? ""} ${a.action ?? ""}`.trim());
    for (const s of body.skipped) io.out(`unresolved: ${s.dependency?.name} ${s.dependency?.version} (${s.reason ?? "skipped"})`);
  }
  if (body.skipped.length > 0) {
    io.err(`tocsin stack check: ${body.skipped.length} item(s) unresolved; they were not checked`);
    return 3;
  }
  if (body.affected.length > 0) return 1;
  if (!values.json) io.out(`No known advisory affects the ${body.checked} checked products.`);
  return 0;
}

async function watch(io: Io, values: Record<string, unknown>): Promise<number> {
  const url = values.webhook;
  if (typeof url !== "string" || url === "") {
    io.err("tocsin stack watch: --webhook <url> is required");
    return 2;
  }
  const stack = await readStack(io);
  if (!stack) return 2;
  const api = new Api(io);
  const made = await api.createWebhookWatchlist("stack", url);
  const list = made.body as { id?: unknown; webhook_secret?: unknown } | null;
  if (!made.ok || typeof list?.id !== "string") {
    io.err(`tocsin stack watch: ${describeFailure(made)}`);
    return 3;
  }
  const up = await api.uploadStack(list.id, stack.items);
  const body = up.body as { items?: unknown; unresolved?: Array<{ product: string; version: string }>; affected?: unknown[] } | null;
  if (!up.ok || typeof body?.items !== "number") {
    io.err(`tocsin stack watch: list ${list.id} made, upload failed: ${describeFailure(up)}`);
    return 3;
  }
  io.out(`watch list ${list.id}: ${body.items} items watched, ${body.affected?.length ?? 0} affected now`);
  if (typeof list.webhook_secret === "string") io.out(`webhook secret (shown once): ${list.webhook_secret}`);
  for (const u of body.unresolved ?? []) io.out(`unresolved: ${u.product} ${u.version}`);
  return (body.unresolved?.length ?? 0) > 0 ? 3 : 0;
}

export async function runStack(io: Io, values: Record<string, unknown>, sub: string | undefined): Promise<number> {
  if (sub === "detect") return detect(io);
  if (sub === "check") return check(io, values);
  if (sub === "watch") return watch(io, values);
  io.err("tocsin stack: use detect, check or watch");
  return 2;
}
