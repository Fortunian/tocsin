// The tocsin.stack.yml format (TCS-125) and the JSON body of
// POST /v1/watchlists/:id/stack: a list of { product, version } items and an
// optional OS package list. The YAML reader takes this one shape only (a
// mapping with "items" as a block list of product/version mappings, and "os"
// as a mapping with release and a block list of package lines). Any other
// YAML is a StackParseError, so a file is never half read.

export interface StackItem {
  product: string;
  version: string;
}

export interface StackOs {
  // "debian 12" or "alpine 3.18": the OS name, then the release.
  release: string;
  // The lines of dpkg-query -W -f='${source:Package} ${Version}\n' or apk list --installed.
  packages: string[];
}

export interface Stack {
  items: StackItem[];
  os?: StackOs;
}

export class StackParseError extends Error {}

const unquote = (v: string): string => {
  const t = v.trim();
  if (t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'")))) return t.slice(1, -1);
  return t;
};

const isNonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** Read a stack from tocsin.stack.yml text. Throws StackParseError on any other shape. */
export function parseStackYaml(text: string): Stack {
  const items: StackItem[] = [];
  let os: { release?: string; packages: string[] } | undefined;
  let section: "items" | "os" | "packages" | null = null;
  let cur: Partial<StackItem> | null = null;
  const flush = (n: number) => {
    if (!cur) return;
    if (!isNonEmpty(cur.product) || !isNonEmpty(cur.version)) throw new StackParseError(`line ${n}: an item needs product and version`);
    items.push({ product: cur.product, version: cur.version });
    cur = null;
  };
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, i) => {
    const n = i + 1;
    const line = raw.replace(/\s+#.*$/, "").replace(/\s+$/, "");
    if (line.trim() === "" || line.trim().startsWith("#")) return;
    const indent = line.length - line.trimStart().length;
    const body = line.trim();
    if (indent === 0) {
      flush(n);
      if (body === "items:") section = "items";
      else if (body === "os:") {
        section = "os";
        os = { packages: [] };
      } else throw new StackParseError(`line ${n}: expected "items:" or "os:"`);
      return;
    }
    if (section === "items") {
      let kv = body;
      if (body.startsWith("- ")) {
        flush(n);
        cur = {};
        kv = body.slice(2).trim();
      } else if (!cur) throw new StackParseError(`line ${n}: an item starts with "- "`);
      const m = /^(product|version):\s*(.+)$/.exec(kv);
      if (!m) throw new StackParseError(`line ${n}: an item has product and version only`);
      cur![m[1] as keyof StackItem] = unquote(m[2]);
      return;
    }
    if ((section === "os" || section === "packages") && os) {
      if (section === "packages" && body.startsWith("- ")) {
        os.packages.push(unquote(body.slice(2)));
        return;
      }
      const m = /^(release|packages):\s*(.*)$/.exec(body);
      if (m?.[1] === "release" && m[2] !== "") {
        os.release = unquote(m[2]);
        section = "os";
        return;
      }
      if (m?.[1] === "packages" && m[2] === "") {
        section = "packages";
        return;
      }
    }
    throw new StackParseError(`line ${n}: unexpected line`);
  });
  flush(lines.length);
  const out: Stack = { items };
  if (os) {
    if (!isNonEmpty(os.release)) throw new StackParseError("os needs release, for example \"debian 12\"");
    out.os = { release: os.release, packages: os.packages };
  }
  return out;
}

/** Read the JSON body form. Throws StackParseError on a bad shape. */
export function parseStackJson(body: unknown): Stack {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new StackParseError("body must be a JSON object { items, os? }");
  const { items, os } = body as { items?: unknown; os?: unknown };
  if (!Array.isArray(items)) throw new StackParseError("items must be an array of { product, version }");
  const out: Stack = { items: [] };
  for (const it of items) {
    const d = it as { product?: unknown; version?: unknown } | null;
    if (!isNonEmpty(d?.product) || !isNonEmpty(d?.version)) throw new StackParseError("every item needs product and version as strings");
    out.items.push({ product: d.product.trim(), version: d.version.trim() });
  }
  if (os !== undefined) {
    const o = os as { release?: unknown; packages?: unknown } | null;
    if (!isNonEmpty(o?.release) || !Array.isArray(o?.packages) || !o.packages.every((p) => typeof p === "string")) {
      throw new StackParseError("os must be { release: \"debian 12\", packages: [lines] }");
    }
    out.os = { release: o.release, packages: o.packages as string[] };
  }
  return out;
}
