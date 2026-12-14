import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../packages/cli/src/cli.js";
import { ALL_RUNTIMES_ABSENT, fakeIo, json, type FakeIo, type FetchCall } from "./helpers.tcs-13.js";

// TCS-113: `tocsin check` and a node coverage entry with pending_release.
// The CLI prints one Note line and keeps exit 0 or 1; exit 3 stays for a
// real coverage gap. Fake fetch only, 0 network calls.
const FIXTURE = new URL("../fixtures/cli/package-lock.json", import.meta.url);
const NOTE = "Note: node security release pre-announced (december-2026-security-releases, 2026-12-02). Tocsin reads it on release day; this is not a coverage gap.";

const AFFECTED = {
  dependency: { ecosystem: "npm", name: "lodash", version: "4.17.20" },
  advisory_id: "tcs_01JA0000000000000000000113",
  cve_ids: ["CVE-2021-23337"],
  severity: { score: 7.2, label: "high" },
  exploited: false,
  fixed_in: "4.17.21",
  action: "Upgrade lodash to 4.17.21 or later.",
  url: "https://example.com/fixture/lodash",
};
const PENDING = {
  post: "december-2026-security-releases",
  url: "https://nodejs.org/en/blog/vulnerability/december-2026-security-releases",
  published: "2026-12-02T00:00:00Z",
};
const NPM_DONE = { ecosystem: "npm", since: "2016-01-05T00:00:00Z", complete: true };
const NODE_PENDING = { ecosystem: "node", since: "2018-03-01T00:00:00Z", complete: true, pending_release: PENDING };

let io: FakeIo | undefined;
afterEach(async () => {
  await io?.cleanup();
  io = undefined;
});

async function setup(argv: string[]): Promise<FakeIo> {
  io = await fakeIo(["check", ...argv]);
  for (const [k, v] of ALL_RUNTIMES_ABSENT) io.commands.set(k, v);
  await copyFile(FIXTURE, join(io.cwd, "package-lock.json"));
  io.commands.set("node --version", { code: 0, stdout: "v24.3.0\n", stderr: "" });
  return io;
}

const isMultipart = (c: FetchCall) => c.body instanceof FormData;
function answer(io: FakeIo, lock: unknown, runtimes: unknown) {
  io.routes.push((c) => (c.method === "POST" && c.url.pathname === "/v1/check" ? json(isMultipart(c) ? lock : runtimes) : undefined));
}
const notes = (io: FakeIo) => io.stdout.filter((l) => l.startsWith("Note: "));

describe("tocsin check with pending_release", () => {
  it("(a) node complete with pending_release, nothing affected: exit 0 and the Note line once", async () => {
    const io = await setup([]);
    answer(io, { checked: 2, affected: [], skipped: [], feed_cursor: 7, coverage: [NPM_DONE] }, { checked: 1, affected: [], skipped: [], feed_cursor: 7, coverage: [NODE_PENDING] });
    expect(await main(io)).toBe(0);
    expect(notes(io)).toEqual([NOTE]);
    expect(io.text().out).toContain("No known advisory affects the 3 checked dependencies.");
  });

  it("(b) the same with one affected item: exit 1 and the Note line", async () => {
    const io = await setup([]);
    answer(io, { checked: 2, affected: [AFFECTED], skipped: [], feed_cursor: 7, coverage: [NPM_DONE] }, { checked: 1, affected: [], skipped: [], feed_cursor: 7, coverage: [NODE_PENDING] });
    expect(await main(io)).toBe(1);
    expect(notes(io)).toEqual([NOTE]);
  });

  it("(c) node complete false with pending_release (a real hold too), nothing affected: exit 3", async () => {
    const io = await setup([]);
    answer(io, { checked: 2, affected: [], skipped: [], feed_cursor: 7, coverage: [NPM_DONE] }, { checked: 1, affected: [], skipped: [], feed_cursor: 7, coverage: [{ ...NODE_PENDING, complete: false }] });
    expect(await main(io)).toBe(3);
    expect(notes(io)).toEqual([NOTE]);
  });

  it("(d) no pending_release: no Note line", async () => {
    const io = await setup([]);
    const { pending_release: _, ...nodeDone } = NODE_PENDING;
    answer(io, { checked: 2, affected: [], skipped: [], feed_cursor: 7, coverage: [NPM_DONE] }, { checked: 1, affected: [], skipped: [], feed_cursor: 7, coverage: [nodeDone] });
    expect(await main(io)).toBe(0);
    expect(notes(io)).toEqual([]);
  });

  it("(e) --json carries pending_release on the node entry", async () => {
    const io = await setup(["--json"]);
    answer(io, { checked: 2, affected: [], skipped: [], feed_cursor: 7, coverage: [NPM_DONE] }, { checked: 1, affected: [], skipped: [], feed_cursor: 7, coverage: [NODE_PENDING] });
    expect(await main(io)).toBe(0);
    const doc = JSON.parse(io.text().out) as { coverage: { ecosystem: string; pending_release?: unknown }[] };
    expect(doc.coverage.find((c) => c.ecosystem === "node")?.pending_release).toEqual(PENDING);
  });
});
