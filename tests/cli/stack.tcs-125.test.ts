import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../packages/cli/src/cli.js";
import { PROBES, parseStackYaml, renderStackYaml } from "../../packages/cli/src/stack.js";
import { fakeIo, json, type FakeIo } from "./helpers.tcs-13";

// TCS-125: tocsin stack detect | check | watch through main(). The fake io
// answers every probe from fixture text; 0 real processes, 0 network calls.

const FIXTURES: Record<string, { stdout?: string; stderr?: string }> = {
  "nginx -v": { stderr: "nginx version: nginx/1.25.3\n" },
  "postgres --version": { stdout: "postgres (PostgreSQL) 16.2 (Debian 16.2-1.pgdg120+2)\n" },
  "redis-server --version": { stdout: "Redis server v=7.2.4 sha=00000000:0 malloc=jemalloc-5.3.0 bits=64 build=1\n" },
  "openssl version": { stdout: "OpenSSL 3.0.13 30 Jan 2024 (Library: OpenSSL 3.0.13 30 Jan 2024)\n" },
  "ssh -V": { stderr: "OpenSSH_9.6p1 Ubuntu-3ubuntu13, OpenSSL 3.0.13 30 Jan 2024\n" },
  "haproxy -v": { stdout: "HAProxy version 2.8.5-1ubuntu3 2023/12/07 - https://haproxy.org/\n" },
  "mysqld --version": { stdout: "/usr/sbin/mysqld  Ver 8.0.36-0ubuntu0.22.04.1 for Linux on x86_64 ((Ubuntu))\n" },
  "docker --version": { stdout: "Docker version 24.0.7, build afdd53b\n" },
  "kubectl version --client": { stdout: "Client Version: v1.29.2\nKustomize Version: v5.0.4\n" },
  "psql --version": { stdout: "psql (PostgreSQL) 16.2 (Debian 16.2-1.pgdg120+2)\n" },
};

const EXPECTED: Record<string, string> = {
  nginx: "1.25.3",
  postgresql: "16.2",
  redis: "7.2.4",
  openssl: "3.0.13",
  openssh: "9.6p1",
  haproxy: "2.8.5",
  mysql: "8.0.36",
  moby: "24.0.7",
  kubernetes: "1.29.2",
};

let io: FakeIo | undefined;
afterEach(async () => {
  await io?.cleanup();
  io = undefined;
});

async function setup(argv: string[], absent: string[] = []): Promise<FakeIo> {
  io = await fakeIo(argv, { TOCSIN_BASE_URL: "https://api-fixture.tocsin.test", TOCSIN_API_KEY: "tcs_fixture_key" });
  for (const p of PROBES) {
    const k = [p.command, ...p.args].join(" ");
    io.commands.set(k, absent.includes(p.product) ? "ENOENT" : { code: 0, stdout: FIXTURES[k]?.stdout ?? "", stderr: FIXTURES[k]?.stderr ?? "" });
  }
  return io;
}

describe("stack detect", () => {
  it("each probe parser reads its fixture output", () => {
    for (const p of PROBES) {
      const k = [p.command, ...p.args].join(" ");
      const f = FIXTURES[k];
      expect(f, k).toBeDefined();
      expect(p.parse(`${f.stdout ?? ""}\n${f.stderr ?? ""}`), k).toBe(EXPECTED[p.product]);
    }
  });

  it("writes tocsin.stack.yml with the found products only", async () => {
    const fio = await setup(["stack", "detect"], ["redis", "moby"]);
    expect(await main(fio)).toBe(0);
    const text = await readFile(join(fio.cwd, "tocsin.stack.yml"), "utf8");
    const parsed = parseStackYaml(text);
    const names = parsed.items.map((i) => i.product);
    expect(names).toContain("nginx");
    expect(names).not.toContain("redis");
    expect(names).not.toContain("moby");
    expect(parsed.items.find((i) => i.product === "nginx")?.version).toBe("1.25.3");
  });

  it("the YAML writer and reader round-trip, and a bad shape throws", () => {
    const s = { items: [{ product: "nginx", version: "1.25.3" }, { product: "redis", version: "7.2.4" }] };
    expect(parseStackYaml(renderStackYaml(s))).toEqual(s);
    expect(() => parseStackYaml("items: [a]\n")).toThrow();
  });
});

describe("stack check", () => {
  async function checkWith(answer: unknown): Promise<{ code: number; fio: FakeIo; body: unknown }> {
    const fio = await setup(["stack", "check"]);
    await writeFile(join(fio.cwd, "tocsin.stack.yml"), renderStackYaml({ items: [{ product: "nginx", version: "1.25.3" }, { product: "nopeprod", version: "1.0" }] }));
    let body: unknown;
    fio.routes.push((c) => {
      if (c.method === "POST" && c.url.pathname === "/v1/check") {
        body = JSON.parse(String(c.body));
        return json(answer);
      }
    });
    return { code: await main(fio), fio, body };
  }

  it("posts the items as product dependencies; clean is exit 0", async () => {
    const r = await checkWith({ checked: 2, affected: [], skipped: [], feed_cursor: 1 });
    expect(r.code).toBe(0);
    expect(r.body).toEqual({ dependencies: [{ ecosystem: "product", name: "nginx", version: "1.25.3" }, { ecosystem: "product", name: "nopeprod", version: "1.0" }] });
  });

  it("affected is exit 1", async () => {
    const r = await checkWith({ checked: 2, affected: [{ dependency: { ecosystem: "product", name: "f5:nginx", version: "1.25.3" }, advisory_id: "tcs_X", severity: "high", action: "Upgrade nginx." }], skipped: [], feed_cursor: 1 });
    expect(r.code).toBe(1);
  });

  it("unresolved is exit 3 and is never printed as clean", async () => {
    const r = await checkWith({ checked: 1, affected: [], skipped: [{ dependency: { ecosystem: "product", name: "nopeprod", version: "1.0" }, reason: "unknown_product" }], feed_cursor: 1 });
    expect(r.code).toBe(3);
    expect(r.fio.text().out + r.fio.text().err).toContain("nopeprod");
    expect(r.fio.text().out).not.toMatch(/no known advisory/i);
  });

  it("no tocsin.stack.yml is a usage error", async () => {
    const fio = await setup(["stack", "check"]);
    expect(await main(fio)).toBe(2);
  });
});

describe("stack watch", () => {
  it("creates a webhook list and uploads the stack to it", async () => {
    const fio = await setup(["stack", "watch", "--webhook", "https://hooks.example.test/x"]);
    await writeFile(join(fio.cwd, "tocsin.stack.yml"), renderStackYaml({ items: [{ product: "nginx", version: "1.25.3" }] }));
    const seen: Array<{ path: string; body: unknown }> = [];
    fio.routes.push((c) => {
      seen.push({ path: `${c.method} ${c.url.pathname}`, body: JSON.parse(String(c.body)) });
      if (c.url.pathname === "/v1/watchlists") return json({ id: "wl_1", name: "stack", webhook_secret: "whsec_fixture" }, 201);
      if (c.url.pathname === "/v1/watchlists/wl_1/stack") return json({ watchlist_id: "wl_1", items: 1, unresolved: [], affected: [], checked: 1, skipped: [], feed_cursor: 1 });
    });
    expect(await main(fio)).toBe(0);
    expect(seen.map((s) => s.path)).toEqual(["POST /v1/watchlists", "POST /v1/watchlists/wl_1/stack"]);
    expect(seen[0].body).toMatchObject({ delivery: "webhook", webhook_url: "https://hooks.example.test/x" });
    expect(seen[1].body).toEqual({ items: [{ product: "nginx", version: "1.25.3" }] });
    expect(fio.text().out).toContain("whsec_fixture");
  });

  it("without --webhook is a usage error", async () => {
    const fio = await setup(["stack", "watch"]);
    expect(await main(fio)).toBe(2);
  });
});
