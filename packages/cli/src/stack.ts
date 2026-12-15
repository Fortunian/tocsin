// `tocsin stack detect | check | watch` (TCS-125). detect runs each probe
// command, reads its version with a pure parser and writes tocsin.stack.yml.
// check sends the file's items to POST /v1/check as product dependencies, and
// its os: section (debian or alpine) as runtimes + os_packages (TCS-140).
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
/** The OS package list (TCS-140): "debian 12" plus dpkg-query or apk list lines. */
export interface StackOs {
  release: string;
  packages: string[];
}
export interface Stack {
  items: StackItem[];
  os?: StackOs;
}

export interface Probe {
  product: string;
  command: string;
  args: string[];
  /** The version in the command's stdout + stderr, or null. */
  parse(text: string): string | null;
  /** The catalog alias the output names, when it differs from product (mysqld that is MariaDB). */
  productOf?(text: string): string;
}

/** A command whose output is read whole (the OS probes, TCS-140). */
export interface OsProbe {
  command: string;
  args: string[];
}

const first = (re: RegExp) => (text: string) => re.exec(text)?.[1] ?? null;

/**
 * One probe per product the catalog names; product is a catalog alias. A
 * version keeps its letter suffix (OpenSSL 1.1.1w, OpenSSH 9.6p1) and drops
 * the distro tail (-1ubuntu3). When two probes give one product, the first
 * that answers wins: psql is read only when postgres gave nothing.
 */
export const PROBES: Probe[] = [
  { product: "nginx", command: "nginx", args: ["-v"], parse: first(/nginx\/(\d+\.\d+\.\d+)/) },
  { product: "postgresql", command: "postgres", args: ["--version"], parse: first(/PostgreSQL\)\s+(\d+(?:\.\d+)+)/) },
  { product: "postgresql", command: "psql", args: ["--version"], parse: first(/PostgreSQL\)\s+(\d+(?:\.\d+)+)/) },
  { product: "redis", command: "redis-server", args: ["--version"], parse: first(/\bv=(\d+\.\d+\.\d+)/) },
  { product: "openssl", command: "openssl", args: ["version"], parse: first(/^OpenSSL\s+(\d+\.\d+\.\d+[a-z]?)/m) },
  { product: "openssh", command: "ssh", args: ["-V"], parse: first(/OpenSSH_(\d+\.\d+(?:p\d+)?)/) },
  { product: "haproxy", command: "haproxy", args: ["-v"], parse: first(/HAProxy version (\d+\.\d+\.\d+)/) },
  {
    product: "mysql",
    command: "mysqld",
    args: ["--version"],
    parse: first(/\bVer\s+(\d+\.\d+\.\d+)/),
    productOf: (text) => (/\bVer\s+\d+\.\d+\.\d+-MariaDB/.test(text) ? "mariadb" : "mysql"),
  },
  { product: "moby", command: "docker", args: ["--version"], parse: first(/Docker version (\d+\.\d+\.\d+)/) },
  // The client is what runs on the box; the catalog alias is kubernetes.
  { product: "kubernetes", command: "kubectl", args: ["version", "--client"], parse: first(/Client Version:\s+v?(\d+\.\d+\.\d+)/) },
];

/** ID and VERSION_ID give the os release, for example "debian 12". */
export const OS_RELEASE_PROBE: OsProbe = { command: "cat", args: ["/etc/os-release"] };
/** The package list per family. dpkg-query names the source package, the name OSV Debian uses. */
export const OS_PACKAGE_PROBES: OsProbe[] = [
  { command: "dpkg-query", args: ["-W", "-f=${source:Package} ${Version}\\n"] },
  { command: "apk", args: ["list", "--installed"] },
  { command: "rpm", args: ["-qa", "--qf", "%{NAME} %{VERSION}-%{RELEASE}\\n"] },
];

/** The os-release fields: ID, VERSION_ID and ID_LIKE (quotes removed). */
export function parseOsRelease(text: string): { id: string; versionId: string; idLike: string[] } | null {
  const f: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const eq = raw.indexOf("=");
    if (eq <= 0) continue;
    f[raw.slice(0, eq).trim()] = unquote(raw.slice(eq + 1));
  }
  if (!f.ID || !f.VERSION_ID) return null;
  return { id: f.ID.toLowerCase(), versionId: f.VERSION_ID, idLike: (f.ID_LIKE ?? "").toLowerCase().split(/\s+/).filter(Boolean) };
}

/** The package probe for a release: dpkg-query on the Debian family, apk on Alpine, rpm on others. */
function packageProbe(r: { id: string; idLike: string[] }): OsProbe {
  const cmd = r.id === "debian" || r.id === "ubuntu" || r.idLike.includes("debian") ? "dpkg-query" : r.id === "alpine" ? "apk" : "rpm";
  return OS_PACKAGE_PROBES.find((p) => p.command === cmd)!;
}

const quote = (s: string) => JSON.stringify(s);

/** The tocsin.stack.yml text of a stack. */
export function renderStackYaml(s: Stack): string {
  const lines = ["# Written by tocsin stack detect. Edit freely; one product and version per item.", "items:"];
  for (const i of s.items) lines.push(`  - product: ${quote(i.product)}`, `    version: ${quote(i.version)}`);
  if (s.os) {
    lines.push("os:", `  release: ${quote(s.os.release)}`, "  packages:");
    for (const p of s.os.packages) lines.push(`    - ${quote(p)}`);
  }
  return lines.join("\n") + "\n";
}

const unquote = (v: string) => {
  const t = v.trim();
  return t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'"))) ? t.slice(1, -1) : t;
};

/** Read the items and os section of tocsin.stack.yml. Throws on any other shape (the server reader is stricter). */
export function parseStackYaml(text: string): Stack {
  const items: StackItem[] = [];
  let section: "items" | "os" | "packages" | null = null;
  let os: { release?: string; packages: string[] } | undefined;
  let cur: Partial<StackItem> | null = null;
  const flush = () => {
    if (!cur) return;
    if (!cur.product || !cur.version) throw new Error("an item needs product and version");
    items.push({ product: cur.product, version: cur.version });
    cur = null;
  };
  for (const raw of text.split(/\r?\n/)) {
    // A space or a tab before "#" starts a comment; indexOf + trimEnd, no regex (TCS-140).
    const sp = raw.indexOf(" #");
    const tab = raw.indexOf("\t#");
    const cut = sp === -1 ? tab : tab === -1 ? sp : Math.min(sp, tab);
    const line = (cut === -1 ? raw : raw.slice(0, cut)).trimEnd();
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      flush();
      if (line === "items:") section = "items";
      else if (line === "os:") {
        section = "os";
        os = { packages: [] };
      } else throw new Error(`unexpected line: ${line}`);
      continue;
    }
    if (section !== "items") {
      const body = line.trim();
      if (section === "packages" && body.startsWith("- ")) {
        os!.packages.push(unquote(body.slice(2)));
        continue;
      }
      const m = /^(release|packages):\s*(.*)$/.exec(body);
      if (m?.[1] === "release" && m[2] !== "") {
        os!.release = unquote(m[2]);
        section = "os";
        continue;
      }
      if (m?.[1] === "packages" && m[2] === "") {
        section = "packages";
        continue;
      }
      throw new Error(`unexpected line: ${line}`);
    }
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
  if (!os) return { items };
  if (!os.release?.trim()) throw new Error('os needs release, for example "debian 12"');
  return { items, os: { release: os.release, packages: os.packages } };
}

/** The OS name and release /v1/check reads (TCS-38: debian and alpine), or null. */
function checkableOs(os: StackOs): { name: "debian" | "alpine"; release: string } | null {
  const [name, ...rest] = os.release.trim().split(/\s+/);
  const n = name?.toLowerCase();
  return (n === "debian" || n === "alpine") && rest.length > 0 ? { name: n, release: rest.join(" ") } : null;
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

const commandOf = (p: { command: string; args: string[] }) => [p.command, ...p.args].join(" ");

/** The probe's stdout + stderr, or null when it cannot run (absent, timed out, non-zero, or exec threw). */
async function run(io: Io, p: { command: string; args: string[] }): Promise<string | null> {
  try {
    const r = await io.exec(p.command, p.args, PROBE_TIMEOUT_MS);
    return r.code === 0 ? `${r.stdout}\n${r.stderr}` : null;
  } catch {
    return null;
  }
}

/** The os section: os-release, then the family's package list. A failed step is a notFound entry, never an empty section. */
async function detectOs(io: Io, notFound: string[]): Promise<StackOs | undefined> {
  const text = await run(io, OS_RELEASE_PROBE);
  const rel = text === null ? null : parseOsRelease(text);
  if (!rel) {
    notFound.push(`os (${commandOf(OS_RELEASE_PROBE)})`);
    return undefined;
  }
  const probe = packageProbe(rel);
  const out = await run(io, probe);
  const packages = [...new Set((out ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== ""))];
  if (packages.length === 0) {
    notFound.push(`os packages (${commandOf(probe)})`);
    return undefined;
  }
  return { release: `${rel.id} ${rel.versionId}`, packages };
}

async function detect(io: Io): Promise<number> {
  const notFound: string[] = [];
  const osNotFound: string[] = [];
  const [texts, os] = await Promise.all([Promise.all(PROBES.map((p) => run(io, p))), detectOs(io, osNotFound)]);
  const items: StackItem[] = [];
  PROBES.forEach((p, i) => {
    const text = texts[i];
    const version = text === null ? null : p.parse(text);
    if (version === null || text === null) {
      notFound.push(`${p.product} (${commandOf(p)})`);
      return;
    }
    const product = p.productOf?.(text) ?? p.product;
    if (!items.some((it) => it.product === product)) items.push({ product, version });
  });
  await writeFile(join(io.cwd, STACK_FILE), renderStackYaml({ items, os }));
  io.out(
    `wrote ${STACK_FILE}: ${items.length} products (${items.map((i) => `${i.product} ${i.version}`).join(", ") || "none found"})` +
      (os ? `, os ${os.release} with ${os.packages.length} packages` : ""),
  );
  notFound.push(...osNotFound);
  if (notFound.length > 0) io.out(`not found: ${notFound.join(", ")}`);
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
  // An os section /v1/check cannot read is not sent; it is listed and the exit is 3, never clean (TCS-140).
  const osSend = stack.os ? checkableOs(stack.os) : null;
  const osUnsent = stack.os && !osSend ? stack.os.release : null;
  if (osUnsent !== null) {
    const line = `os: ${osUnsent}: not sent, /v1/check reads debian and alpine only`;
    if (values.json) io.err(line);
    else io.out(line);
  }
  if (stack.items.length === 0 && !osSend) {
    io.err(`tocsin stack check: nothing to send`);
    return 3;
  }
  const api = new Api(io);
  const r = await api.checkDependencies(
    stack.items.map((i) => ({ ecosystem: "product", name: i.product, version: i.version })),
    osSend && stack.os ? { ...osSend, packages: stack.os.packages } : undefined,
  );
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
  const code = exitFor(body.affected.length, body.skipped, osUnsent !== null);
  const unjudged = body.skipped.filter((s) => !REVIEW_BY_HAND.has(s.reason ?? ""));
  if (unjudged.length > 0) io.err(`tocsin stack check: ${unjudged.length} item(s) unresolved; they were not checked`);
  if (osUnsent !== null) io.err(`tocsin stack check: os ${osUnsent} was not checked`);
  printReviewByHand(io, body.skipped, values.json === true);
  if (code === 0 && body.skipped.length === 0 && !values.json) io.out(`No known advisory affects the ${body.checked} checked products.`);
  return code;
}

// Skip reasons a person can settle from the advisory text (TCS-144): the item
// was judged "may affect you", so they alone never make the exit 3.
const REVIEW_BY_HAND: ReadonlySet<string> = new Set(["check_advisory", "invalid_range"]);

/**
 * The exit code of stack check and stack watch (TCS-144): 1 when an item is
 * affected; else 3 when an item could not be judged (invalid_version,
 * unknown_product, partial_coverage, any other reason, or an unsent os);
 * else 0, also when the only skips are check_advisory or invalid_range.
 */
export function exitFor(affected: number, skipped: Array<{ reason?: string }>, osUnsent: boolean): number {
  if (affected > 0) return 1;
  if (osUnsent || skipped.some((s) => !REVIEW_BY_HAND.has(s.reason ?? ""))) return 3;
  return 0;
}

// Printed on stdout, or on stderr with --json so stdout stays one JSON document.
function printReviewByHand(io: Io, skipped: Array<{ dependency?: { name?: string; version?: string }; reason?: string }>, json = false): void {
  const hand = skipped.filter((s) => REVIEW_BY_HAND.has(s.reason ?? ""));
  if (hand.length === 0) return;
  const say = (line: string) => (json ? io.err(line) : io.out(line));
  say(`review by hand: ${hand.length} item(s) have an advisory whose affected versions are not a range`);
  for (const s of hand) say(`review by hand: ${s.dependency?.name} ${s.dependency?.version} (${s.reason})`);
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
  const up = await api.uploadStack(list.id, stack.items, stack.os);
  const body = up.body as {
    items?: unknown;
    unresolved?: Array<{ product: string; version: string; reason?: string }>;
    skipped?: Array<{ dependency?: { name?: string; version?: string }; reason?: string }>;
    affected?: unknown[];
  } | null;
  if (!up.ok || typeof body?.items !== "number") {
    io.err(`tocsin stack watch: list ${list.id} made, upload failed: ${describeFailure(up)}`);
    return 3;
  }
  io.out(`watch list ${list.id}: ${body.items} items watched, ${body.affected?.length ?? 0} affected now`);
  if (typeof list.webhook_secret === "string") io.out(`webhook secret (shown once): ${list.webhook_secret}`);
  for (const u of body.unresolved ?? []) io.out(`unresolved: ${u.product} ${u.version}${u.reason ? ` (${u.reason})` : ""}`);
  // A skipped item (invalid_version, check_advisory, ...) was not checked either (TCS-140).
  const skipped = Array.isArray(body.skipped) ? body.skipped : [];
  for (const s of skipped) io.out(`unresolved: ${s.dependency?.name} ${s.dependency?.version} (${s.reason ?? "skipped"})`);
  printReviewByHand(io, skipped);
  const unresolved = (body.unresolved ?? []).map((u) => ({ reason: u.reason ?? "unknown_product" }));
  return exitFor(body.affected?.length ?? 0, [...unresolved, ...skipped], false);
}

export async function runStack(io: Io, values: Record<string, unknown>, sub: string | undefined): Promise<number> {
  if (sub === "detect") return detect(io);
  if (sub === "check") return check(io, values);
  if (sub === "watch") return watch(io, values);
  io.err("tocsin stack: use detect, check or watch");
  return 2;
}
