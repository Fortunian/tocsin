// TCS-126: `tocsin watch --email` sets the key's default watch list to email
// delivery. Fake io answers every call; 0 network calls.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../packages/cli/src/cli.js";
import { fakeIo, json, type FakeIo, type FetchCall } from "./helpers.tcs-13.js";

const KEY = "tcs_fixture_key_126";
const LIST_ID = "wl_fixture_default_126";
const LOCKFILE = JSON.stringify({
  name: "f", version: "1.0.0", lockfileVersion: 3, requires: true,
  packages: { "": { name: "f", version: "1.0.0", dependencies: { ms: "2.1.2" } }, "node_modules/ms": { version: "2.1.2" } },
});

let io: FakeIo | undefined;
afterEach(async () => {
  await io?.cleanup();
  io = undefined;
});

interface Server { lists: { id: string; name: string }[]; delivery: string; patchFails?: boolean }
const path = (c: FetchCall) => `${c.method} ${c.url.pathname}`;

function serve(f: FakeIo, s: Server): void {
  f.routes.push((c) => {
    const p = c.url.pathname;
    const row = (id: string, name: string) => ({ id, name, delivery: s.delivery, created_at: "2026-09-01T00:00:00.000Z" });
    if (c.method === "GET" && p === "/v1/watchlists") return json({ watchlists: s.lists.map((l) => row(l.id, l.name)) });
    if (c.method === "POST" && p === "/v1/watchlists") {
      s.lists.push({ id: LIST_ID, name: "default" });
      return json({ ...row(LIST_ID, "default"), cursor: 0 }, 201);
    }
    if (c.method === "POST" && p.endsWith("/lockfile")) return json({ dependencies: 1, affected: [], skipped: [], feed_cursor: 1 });
    const id = /^\/v1\/watchlists\/([^/]+)$/.exec(p)?.[1];
    if (c.method === "PATCH" && id) {
      if (s.patchFails) return json({ error: "internal error" }, 500);
      s.delivery = (JSON.parse(String(c.body)) as { delivery: string }).delivery;
      return json(row(id, "default"));
    }
    if (c.method === "GET" && id) return json({ ...row(id, "default"), dependencies: 1, last_delivery_at: null });
    return undefined;
  });
}

describe("tocsin watch --email", () => {
  it("creates the default list when absent and PATCHes delivery email", async () => {
    io = await fakeIo(["watch", "--email"], { TOCSIN_API_KEY: KEY });
    const s: Server = { lists: [], delivery: "poll" };
    serve(io, s);
    expect(await main(io)).toBe(0);
    expect(io.calls.map(path)).toEqual([
      "GET /v1/watchlists",
      "POST /v1/watchlists",
      `PATCH /v1/watchlists/${LIST_ID}`,
      "GET /v1/watchlists",
      `GET /v1/watchlists/${LIST_ID}`,
    ]);
    expect(JSON.parse(String(io.calls[2].body))).toEqual({ delivery: "email" });
    expect(s.delivery).toBe("email");
    expect(io.text().out).toContain("now mails alerts to the confirmed email of this key");
    expect(io.text().out + io.text().err).not.toContain(KEY);
  });

  it("uses the existing default list and creates none", async () => {
    io = await fakeIo(["watch", "--email"], { TOCSIN_API_KEY: KEY });
    serve(io, { lists: [{ id: LIST_ID, name: "default" }], delivery: "poll" });
    expect(await main(io)).toBe(0);
    expect(io.calls.filter((c) => path(c) === "POST /v1/watchlists")).toHaveLength(0);
  });

  it("no key exits 2 with 0 calls", async () => {
    io = await fakeIo(["watch", "--email"], {});
    serve(io, { lists: [], delivery: "poll" });
    expect(await main(io)).toBe(2);
    expect(io.calls).toHaveLength(0);
    expect(io.text().err).toContain("--email needs TOCSIN_API_KEY");
  });

  it("an API failure exits 3", async () => {
    io = await fakeIo(["watch", "--email"], { TOCSIN_API_KEY: KEY });
    serve(io, { lists: [{ id: LIST_ID, name: "default" }], delivery: "poll", patchFails: true });
    expect(await main(io)).toBe(3);
    expect(io.text().err).toContain("watch --email failed");
  });

  it("--upload --email uploads and then sets email", async () => {
    io = await fakeIo(["watch", "--upload", "--email"], { TOCSIN_API_KEY: KEY });
    await writeFile(join(io.cwd, "package-lock.json"), LOCKFILE);
    const s: Server = { lists: [{ id: LIST_ID, name: "default" }], delivery: "poll" };
    serve(io, s);
    expect(await main(io)).toBe(0);
    expect(io.calls.map(path).slice(0, 3)).toEqual(["GET /v1/watchlists", `POST /v1/watchlists/${LIST_ID}/lockfile`, `PATCH /v1/watchlists/${LIST_ID}`]);
    expect(s.delivery).toBe("email");
  });

  it("USAGE lists --email", async () => {
    io = await fakeIo(["help"], {});
    await main(io);
    expect(io.text().out + io.text().err).toContain("--email");
  });
});
