import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../packages/cli/src/cli.js";
import { OS_PACKAGE_PROBES, OS_RELEASE_PROBE, PROBES, parseStackYaml, renderStackYaml, type Stack } from "../../packages/cli/src/stack.js";
import { fakeIo, json, type FakeIo } from "./helpers.tcs-13";

// TCS-140: tocsin stack check | watch through main(). The fake io answers
// every request from a fixture; 0 real processes, 0 network calls.

let io: FakeIo | undefined;
afterEach(async () => {
  await io?.cleanup();
  io = undefined;
});

async function setup(argv: string[]): Promise<FakeIo> {
  io = await fakeIo(argv, { TOCSIN_BASE_URL: "https://api-fixture.tocsin.test", TOCSIN_API_KEY: "tcs_fixture_key" });
  await writeFile(join(io.cwd, "tocsin.stack.yml"), renderStackYaml({ items: [{ product: "nginx", version: "not-a-version" }] }));
  return io;
}

const INVALID = { dependency: { ecosystem: "product", name: "nginx", version: "not-a-version" }, reason: "invalid_version" };

describe("item 2: an invalid version is never a clean exit", () => {
  it("stack check: a skipped invalid_version item is exit 3", async () => {
    const fio = await setup(["stack", "check"]);
    fio.routes.push((c) => (c.url.pathname === "/v1/check" ? json({ checked: 0, affected: [], skipped: [INVALID], feed_cursor: 1 }) : undefined));
    expect(await main(fio)).toBe(3);
    expect(fio.text().out).toContain("nginx not-a-version (invalid_version)");
  });

  it("stack watch: unresolved [] with a non-empty skipped is exit 3 and prints the item", async () => {
    const fio = await setup(["stack", "watch", "--webhook", "https://hooks.example.test/x"]);
    fio.routes.push((c) => {
      if (c.url.pathname === "/v1/watchlists") return json({ id: "wl_1", name: "stack", webhook_secret: "whsec_fixture" }, 201);
      if (c.url.pathname === "/v1/watchlists/wl_1/stack") return json({ watchlist_id: "wl_1", items: 1, unresolved: [], affected: [], checked: 1, skipped: [INVALID], feed_cursor: 1 });
    });
    expect(await main(fio)).toBe(3);
    expect(fio.text().out).toContain("unresolved: nginx not-a-version (invalid_version)");
  });

  it("stack watch: an unresolved invalid_version item prints its reason and is exit 3", async () => {
    const fio = await setup(["stack", "watch", "--webhook", "https://hooks.example.test/x"]);
    fio.routes.push((c) => {
      if (c.url.pathname === "/v1/watchlists") return json({ id: "wl_1", name: "stack", webhook_secret: "whsec_fixture" }, 201);
      if (c.url.pathname === "/v1/watchlists/wl_1/stack")
        return json({ watchlist_id: "wl_1", items: 1, unresolved: [{ product: "nginx", version: "not-a-version", reason: "invalid_version" }], affected: [], checked: 1, skipped: [], feed_cursor: 1 });
    });
    expect(await main(fio)).toBe(3);
    expect(fio.text().out).toContain("unresolved: nginx not-a-version (invalid_version)");
  });
});

// TCS-140 item 3: the CLI reads the os: section of tocsin.stack.yml and sends
// it, or exits 3 when /v1/check cannot read that OS.
const DEB_PKGS = ["openssl 3.0.15-1~deb12u1", "zlib 1:1.2.13.dfsg-1"];
const CLEAN = { checked: 3, affected: [], skipped: [], feed_cursor: 1 };

async function setupStack(argv: string[], s: Stack): Promise<FakeIo> {
  io = await fakeIo(argv, { TOCSIN_BASE_URL: "https://api-fixture.tocsin.test", TOCSIN_API_KEY: "tcs_fixture_key" });
  await writeFile(join(io.cwd, "tocsin.stack.yml"), renderStackYaml(s));
  return io;
}

describe("item 3: the os: section is sent, or the exit is 3", () => {
  it("the CLI YAML reader round-trips a stack with an os: section", () => {
    const s: Stack = { items: [{ product: "nginx", version: "1.25.3" }], os: { release: "debian 12", packages: DEB_PKGS } };
    expect(parseStackYaml(renderStackYaml(s))).toEqual(s);
  });

  it("the writer renders the os: section as the server reader expects it (same text as tests/watch/stack-os.tcs-140.test.ts)", () => {
    const pkgs = [...DEB_PKGS, "this is not a package line"];
    expect(renderStackYaml({ items: [], os: { release: "debian 12", packages: pkgs } })).toBe(
      [
        "# Written by tocsin stack detect. Edit freely; one product and version per item.",
        "items:",
        "os:",
        '  release: "debian 12"',
        "  packages:",
        ...pkgs.map((p) => `    - ${JSON.stringify(p)}`),
      ].join("\n") + "\n",
    );
  });

  it("stack check with os debian 12 sends runtimes.debian and os_packages with the products", async () => {
    const fio = await setupStack(["stack", "check"], { items: [{ product: "nginx", version: "1.25.3" }], os: { release: "debian 12", packages: DEB_PKGS } });
    let sent: unknown;
    fio.routes.push((c) => {
      if (c.url.pathname !== "/v1/check") return undefined;
      sent = JSON.parse(String(c.body));
      return json(CLEAN);
    });
    expect(await main(fio)).toBe(0);
    expect(sent).toEqual({
      dependencies: [{ ecosystem: "product", name: "nginx", version: "1.25.3" }],
      runtimes: { debian: "12" },
      os_packages: DEB_PKGS.join("\n"),
    });
  });

  it("stack check with os alpine 3.18 sends runtimes.alpine", async () => {
    const fio = await setupStack(["stack", "check"], { items: [], os: { release: "alpine 3.18", packages: ["musl-1.2.4-r2 x86_64 {musl} (MIT) [installed]"] } });
    let sent: { runtimes?: unknown } | undefined;
    fio.routes.push((c) => {
      if (c.url.pathname !== "/v1/check") return undefined;
      sent = JSON.parse(String(c.body));
      return json(CLEAN);
    });
    expect(await main(fio)).toBe(0);
    expect(sent?.runtimes).toEqual({ alpine: "3.18" });
  });

  it("stack check with os rocky 9 sends nothing for it, prints why and exits 3 on an otherwise clean answer", async () => {
    const fio = await setupStack(["stack", "check"], { items: [{ product: "nginx", version: "1.25.3" }], os: { release: "rocky 9", packages: ["openssl 3.0.7-27.el9"] } });
    let sent: unknown;
    fio.routes.push((c) => {
      if (c.url.pathname !== "/v1/check") return undefined;
      sent = JSON.parse(String(c.body));
      return json({ checked: 1, affected: [], skipped: [], feed_cursor: 1 });
    });
    expect(await main(fio)).toBe(3);
    expect(sent).toEqual({ dependencies: [{ ecosystem: "product", name: "nginx", version: "1.25.3" }] });
    expect(fio.text().out).toContain("os: rocky 9: not sent, /v1/check reads debian and alpine only");
    expect(fio.text().out).not.toContain("No known advisory");
  });

  it("stack watch sends os in the upload body", async () => {
    const os = { release: "debian 12", packages: DEB_PKGS };
    const fio = await setupStack(["stack", "watch", "--webhook", "https://hooks.example.test/x"], { items: [{ product: "nginx", version: "1.25.3" }], os });
    let upload: unknown;
    fio.routes.push((c) => {
      if (c.url.pathname === "/v1/watchlists") return json({ id: "wl_1", name: "stack", webhook_secret: "whsec_fixture" }, 201);
      if (c.url.pathname === "/v1/watchlists/wl_1/stack") {
        upload = JSON.parse(String(c.body));
        return json({ watchlist_id: "wl_1", items: 3, unresolved: [], affected: [], checked: 3, skipped: [], feed_cursor: 1 });
      }
    });
    expect(await main(fio)).toBe(0);
    expect(upload).toEqual({ items: [{ product: "nginx", version: "1.25.3" }], os });
  });

  it("stack watch: an OS line the server answers unresolved is printed and exit 3", async () => {
    const fio = await setupStack(["stack", "watch", "--webhook", "https://hooks.example.test/x"], { items: [], os: { release: "debian 12", packages: ["bad line"] } });
    fio.routes.push((c) => {
      if (c.url.pathname === "/v1/watchlists") return json({ id: "wl_1", name: "stack", webhook_secret: "whsec_fixture" }, 201);
      if (c.url.pathname === "/v1/watchlists/wl_1/stack")
        return json({ watchlist_id: "wl_1", items: 0, unresolved: [{ product: "os:debian 12", version: "bad line", reason: "not a package line" }], affected: [], checked: 0, skipped: [], feed_cursor: 1 });
    });
    expect(await main(fio)).toBe(3);
    expect(fio.text().out).toContain("unresolved: os:debian 12 bad line (not a package line)");
  });
});

// Item 5: stack detect. Every probe answers from fixture text through main().
const key = (p: { command: string; args: string[] }) => [p.command, ...p.args].join(" ");
const probe = (product: string, command: string) => {
  const p = PROBES.find((x) => x.product === product && x.command === command);
  if (!p) throw new Error(`no probe ${product} ${command}`);
  return p;
};
const OS_RELEASE_DEBIAN = 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nNAME="Debian GNU/Linux"\nVERSION_ID="12"\nVERSION="12 (bookworm)"\nID=debian\n';
const DPKG_OUT = "openssl 3.0.15-1~deb12u1\nzlib 1:1.2.13.dfsg-1\nopenssl 3.0.15-1~deb12u1\n";
const dpkg = () => OS_PACKAGE_PROBES.find((p) => p.command === "dpkg-query")!;

async function detectWith(answers: Record<string, string>): Promise<{ code: number; fio: FakeIo; stack: Stack }> {
  io = await fakeIo(["stack", "detect"], {});
  for (const p of [...PROBES, OS_RELEASE_PROBE, ...OS_PACKAGE_PROBES]) {
    const k = key(p);
    io.commands.set(k, k in answers ? { code: 0, stdout: answers[k], stderr: "" } : "ENOENT");
  }
  const code = await main(io);
  const stack = parseStackYaml(await readFile(join(io.cwd, "tocsin.stack.yml"), "utf8"));
  return { code, fio: io, stack };
}

describe("item 5: stack detect", () => {
  it("mysqld MariaDB output is mariadb, not mysql", () => {
    const p = probe("mysql", "mysqld");
    const text = "/usr/sbin/mysqld  Ver 10.11.6-MariaDB-0+deb12u1 for debian-linux-gnu on x86_64 (Debian 12)\n";
    expect(p.parse(text)).toBe("10.11.6");
    expect(p.productOf?.(text)).toBe("mariadb");
    expect(p.productOf?.("/usr/sbin/mysqld  Ver 8.0.36-0ubuntu0.22.04.1 for Linux on x86_64 ((Ubuntu))\n") ?? "mysql").toBe("mysql");
  });

  it("keeps version suffixes: OpenSSL 1.1.1w, OpenSSH 9.6p1; distro tails stay out", () => {
    expect(probe("openssl", "openssl").parse("OpenSSL 1.1.1w  11 Sep 2023\n")).toBe("1.1.1w");
    expect(probe("openssh", "ssh").parse("OpenSSH_9.6p1 Ubuntu-3ubuntu13, OpenSSL 3.0.13 30 Jan 2024\n")).toBe("9.6p1");
    expect(probe("openssh", "ssh").parse("OpenSSH_8.9, OpenSSL 3.0.2\n")).toBe("8.9");
    expect(probe("haproxy", "haproxy").parse("HAProxy version 2.8.5-1ubuntu3 2023/12/07\n")).toBe("2.8.5");
  });

  it("kubectl and psql probes give kubernetes and postgresql", () => {
    expect(probe("kubernetes", "kubectl").parse("Client Version: v1.29.2\nKustomize Version: v5.0.4-0.20230601165947-6ce0bf390ce3\n")).toBe("1.29.2");
    expect(probe("postgresql", "psql").parse("psql (PostgreSQL) 16.2 (Ubuntu 16.2-1.pgdg22.04+1)\n")).toBe("16.2");
  });

  it("through main: MariaDB, suffixes, kubectl, psql only when postgres is absent, an os: section, and absent probes listed", async () => {
    const r = await detectWith({
      [key(probe("mysql", "mysqld"))]: "/usr/sbin/mysqld  Ver 10.11.6-MariaDB for debian-linux-gnu on x86_64\n",
      [key(probe("openssl", "openssl"))]: "OpenSSL 1.1.1w  11 Sep 2023\n",
      [key(probe("openssh", "ssh"))]: "OpenSSH_9.6p1 Debian-3, OpenSSL 3.0.13\n",
      [key(probe("kubernetes", "kubectl"))]: "Client Version: v1.29.2\n",
      [key(probe("postgresql", "psql"))]: "psql (PostgreSQL) 16.2\n",
      [key(OS_RELEASE_PROBE)]: OS_RELEASE_DEBIAN,
      [key(dpkg())]: DPKG_OUT,
    });
    expect(r.code).toBe(0);
    expect(r.stack.items).toEqual([
      { product: "postgresql", version: "16.2" },
      { product: "openssl", version: "1.1.1w" },
      { product: "openssh", version: "9.6p1" },
      { product: "mariadb", version: "10.11.6" },
      { product: "kubernetes", version: "1.29.2" },
    ]);
    expect(r.stack.os).toEqual({ release: "debian 12", packages: ["openssl 3.0.15-1~deb12u1", "zlib 1:1.2.13.dfsg-1"] });
    const out = r.fio.text().out;
    expect(out).toMatch(/^not found: .*redis \(redis-server --version\)/m);
    expect(out).toContain("nginx (nginx -v)");
    expect(out).toContain("postgresql (postgres --version)");
    expect(out).not.toContain("(psql --version)");
    expect(r.fio.execCalls).not.toContain(key(OS_PACKAGE_PROBES.find((p) => p.command === "rpm")!));
  });

  it("alpine reads apk list; another release reads rpm; the os-release file absent is listed", async () => {
    const apk = OS_PACKAGE_PROBES.find((p) => p.command === "apk")!;
    const a = await detectWith({ [key(OS_RELEASE_PROBE)]: "ID=alpine\nVERSION_ID=3.18.4\n", [key(apk)]: "musl-1.2.4-r2 x86_64 {musl} (MIT) [installed]\n" });
    expect(a.stack.os).toEqual({ release: "alpine 3.18.4", packages: ["musl-1.2.4-r2 x86_64 {musl} (MIT) [installed]"] });
    await io?.cleanup();
    const rpm = OS_PACKAGE_PROBES.find((p) => p.command === "rpm")!;
    const b = await detectWith({ [key(OS_RELEASE_PROBE)]: 'ID="rocky"\nVERSION_ID="9.3"\nID_LIKE="rhel centos fedora"\n', [key(rpm)]: "openssl 3.0.7-27.el9\n" });
    expect(b.stack.os).toEqual({ release: "rocky 9.3", packages: ["openssl 3.0.7-27.el9"] });
    await io?.cleanup();
    const c = await detectWith({});
    expect(c.code).toBe(0);
    expect(c.stack.os).toBeUndefined();
    expect(c.fio.text().out).toContain("os (cat /etc/os-release)");
  });

  it("postgres wins over psql: one postgresql item, the server version", async () => {
    const r = await detectWith({
      [key(probe("postgresql", "postgres"))]: "postgres (PostgreSQL) 16.2\n",
      [key(probe("postgresql", "psql"))]: "psql (PostgreSQL) 15.6\n",
    });
    expect(r.stack.items).toEqual([{ product: "postgresql", version: "16.2" }]);
  });

  it("a package probe that fails is listed, and no empty os: section is written", async () => {
    const r = await detectWith({ [key(OS_RELEASE_PROBE)]: OS_RELEASE_DEBIAN });
    expect(r.stack.os).toBeUndefined();
    expect(r.fio.text().out).toContain(`os packages (${key(dpkg())})`);
  });

  it("a probe whose exec throws is listed, not fatal", async () => {
    io = await fakeIo(["stack", "detect"], {});
    // No command listed: the fake exec throws on every probe.
    expect(await main(io)).toBe(0);
    expect(io.text().out).toContain("nginx (nginx -v)");
  });
});
