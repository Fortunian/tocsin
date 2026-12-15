// TCS-126: `tocsin watch --email` finds or makes the key's default watch list
// and PATCHes it to email delivery. `--upload --email` uploads first.
// The fake io answers every call from seeded data; 0 network calls.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main, USAGE } from "../../packages/cli/src/cli.js";
import { fakeIo, json, type FakeIo, type FetchCall } from "./helpers.tcs-13.js";

const KEY = "tcs_fixture_key_126";
const LIST_ID = "wl_fixture_default_126";
const OTHER_ID = "wl_fixture_other_126";
const LINE = (id: string) => `email alerts on for watch list default (${id}); they go to the email of your API key`;

const LOCKFILE = JSON.stringify({
  name: "email-fixture",
  version: "1.0.0",
  lockfileVersion: 3,
  requires: true,
  packages: {
    "": { name: "email-fixture", version: "1.0.0", dependencies: { ms: "2.1.2" } },
    "node_modules/ms": { version: "2.1.2" },
  },
});

let io: FakeIo | undefined;
afterEach(async () => {
  await io?.cleanup();
  io = undefined;
});

interface Server {
  lists: { id: string; name: string }[];
  patchStatus?: number;
}

const path = (c: FetchCall) => `${c.method} ${c.url.pathname}`;
const list = (id: string, name: string, delivery = "poll") => ({ id, name, delivery, created_at: "2026-09-01T00:00:00.000Z" });

function serve(io: FakeIo, s: Server): void {
  io.routes.push((c) => {
    const p = c.url.pathname;
    if (c.method === "GET" && p === "/v1/watchlists") return json({ watchlists: s.lists.map((l) => list(l.id, l.name)) });
    if (c.method === "POST" && p === "/v1/watchlists") {
      const name = (JSON.parse(String(c.body)) as { name: string }).name;
      s.lists.push({ id: LIST_ID, name });
      return json({ ...list(LIST_ID, name), cursor: 0 }, 201);
    }
    if (c.method === "POST" && p.endsWith("/lockfile")) return json({ dependencies: 1, affected: [], skipped: [], feed_cursor: 3 });
    const id = /^\/v1\/watchlists\/([^/]+)$/.exec(p)?.[1];
    if (c.method === "PATCH" && id) {
      if (s.patchStatus && s.patchStatus !== 200) return json({ error: "internal error" }, s.patchStatus);
      return json({ id, delivery: "email" });
    }
    if (c.method === "GET" && id) {
      return json({ ...list(id, "default"), dependencies: 1, dependencies_uploaded_at: null, last_delivery_at: null });
    }
    return undefined;
  });
}

describe("tocsin watch --email", () => {
  it("creates the default list when absent, then PATCHes delivery email", async () => {
    io = await fakeIo(["watch", "--email"], { TOCSIN_API_KEY: KEY });
    serve(io, { lists: [{ id: OTHER_ID, name: "other" }] });
    expect(await main(io)).toBe(0);
    expect(io.calls.map(path)).toEqual(["GET /v1/watchlists", "POST /v1/watchlists", `PATCH /v1/watchlists/${LIST_ID}`]);
    expect(JSON.parse(String(io.calls[1].body))).toEqual({ name: "default" });
    const patch = io.calls[2];
    expect(JSON.parse(String(patch.body))).toEqual({ delivery: "email" });
    expect(patch.headers["content-type"]).toBe("application/json");
    expect(io.calls.every((c) => c.headers.authorization === `Bearer ${KEY}`)).toBe(true);
    const { out, err } = io.text();
    expect(out).toContain(LINE(LIST_ID));
    expect(out + err).not.toContain(KEY);
  });

  it("PATCHes the existing default list only, no create", async () => {
    io = await fakeIo(["watch", "--email"], { TOCSIN_API_KEY: KEY });
    serve(io, { lists: [{ id: OTHER_ID, name: "other" }, { id: "wl_existing_126", name: "default" }] });
    expect(await main(io)).toBe(0);
    expect(io.calls.map(path)).toEqual(["GET /v1/watchlists", "PATCH /v1/watchlists/wl_existing_126"]);
    expect(io.text().out).toContain(LINE("wl_existing_126"));
  });

  it("exits 2 with no API key and makes no call", async () => {
    io = await fakeIo(["watch", "--email"], {});
    expect(await main(io)).toBe(2);
    expect(io.calls).toEqual([]);
    expect(io.text().err).toContain("--email needs TOCSIN_API_KEY");
  });

  it("exits 3 when the PATCH fails", async () => {
    io = await fakeIo(["watch", "--email"], { TOCSIN_API_KEY: KEY });
    serve(io, { lists: [{ id: LIST_ID, name: "default" }], patchStatus: 500 });
    expect(await main(io)).toBe(3);
    const { out, err } = io.text();
    expect(out).not.toContain("email alerts on");
    expect(err).toContain("watch --email failed: 500 internal error");
  });

  it("--upload --email uploads first, then sets email", async () => {
    io = await fakeIo(["watch", "--upload", "--email"], { TOCSIN_API_KEY: KEY });
    await writeFile(join(io.cwd, "package-lock.json"), LOCKFILE);
    serve(io, { lists: [] });
    expect(await main(io)).toBe(0);
    const calls = io.calls.map(path);
    const upload = calls.indexOf(`POST /v1/watchlists/${LIST_ID}/lockfile`);
    const patch = calls.indexOf(`PATCH /v1/watchlists/${LIST_ID}`);
    expect(upload).toBeGreaterThan(-1);
    expect(patch).toBeGreaterThan(upload);
    expect(calls.filter((c) => c === "POST /v1/watchlists")).toHaveLength(1);
    const { out } = io.text();
    expect(out).toContain(`uploaded 1 dependencies to watch list default (${LIST_ID})`);
    expect(out).toContain(LINE(LIST_ID));
  });

  it("--help lists --email", async () => {
    io = await fakeIo(["watch", "--help"]);
    expect(await main(io)).toBe(0);
    expect(io.text().out).toMatch(/--email\s+\S/);
    expect(USAGE).toContain("--email");
  });
});
