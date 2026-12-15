import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { call, seedKey, seedList, storedDeps } from "./helpers.tcs-37";

// TCS-140 item 3: an OS package line the parser cannot read is answered in
// unresolved (and in skipped), never dropped. Through the production entry
// (src/index.ts). Each test seeds its own key and list.

interface StackAnswer {
  items: number;
  unresolved: Array<{ product: string; version: string; reason?: string }>;
  skipped: Array<{ file?: string; raw?: string; reason?: string }>;
}

const GOOD = ["openssl 3.0.15-1~deb12u1", "zlib 1:1.2.13.dfsg-1"];
const BAD = "this is not a package line";
const CLI_YAML = [
  "# Written by tocsin stack detect. Edit freely; one product and version per item.",
  "items:",
  "os:",
  '  release: "debian 12"',
  "  packages:",
  ...[...GOOD, BAD].map((p) => `    - ${JSON.stringify(p)}`),
].join("\n") + "\n";

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("stack upload: OS lines reach unresolved", () => {
  it("a JSON os section: the bad line is unresolved with a reason, the 2 good packages are stored", async () => {
    const key = await seedKey();
    const list = await seedList(key.id);
    const res = await call("POST", `/v1/watchlists/${list}/stack`, {
      token: key.token,
      json: { items: [], os: { release: "debian 12", packages: [...GOOD, BAD] } },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as StackAnswer;
    expect(body.unresolved).toEqual([{ product: "os:debian 12", version: BAD, reason: "not a package line" }]);
    expect(body.skipped).toContainEqual(expect.objectContaining({ file: "os_packages", raw: BAD, reason: "not a package line" }));
    expect(body.items).toBe(2);
    const rows = await storedDeps(list);
    expect(rows.map((r) => `${r.dep_ecosystem} ${r.dep_name}`).sort()).toEqual(["Debian:12 openssl", "Debian:12 zlib"]);
  });

  it("a dpkg -l row (binary name) is unresolved with its reason, never clean", async () => {
    const key = await seedKey();
    const list = await seedList(key.id);
    const dpkgL = "ii  libssl3:amd64  3.0.15-1~deb12u1  amd64  Secure Sockets Layer toolkit";
    const res = await call("POST", `/v1/watchlists/${list}/stack`, {
      token: key.token,
      json: { items: [], os: { release: "debian 12", packages: [GOOD[0], dpkgL] } },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as StackAnswer;
    expect(body.unresolved).toEqual([{ product: "os:debian 12", version: dpkgL, reason: "binary_package_name" }]);
  });

  it("the os section in the CLI stack file text reads the same through the server YAML reader", async () => {
    const key = await seedKey();
    const list = await seedList(key.id);
    // The exact text the CLI writer renders for this stack (tests/cli/stack.tcs-140.test.ts asserts the same text).
    const yml = CLI_YAML;
    const form = new FormData();
    form.append("tocsin.stack.yml", new Blob([yml], { type: "application/yaml" }), "tocsin.stack.yml");
    const res = await call("POST", `/v1/watchlists/${list}/stack`, { token: key.token, form });
    expect(res.status).toBe(200);
    const body = (await res.json()) as StackAnswer;
    expect(body.items).toBe(2);
    expect(body.unresolved).toEqual([{ product: "os:debian 12", version: BAD, reason: "not a package line" }]);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM watchlist_dependencies WHERE watchlist_id = ?").bind(list).first<{ n: number }>();
    expect(n?.n).toBe(2);
  });
});
