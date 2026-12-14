import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../action/check.mjs";
import { json, world, type World } from "./helpers.tcs-33.js";

// TCS-113: the GitHub Action prints one Note line for a coverage entry with
// pending_release, and keeps its exit code. Fake fetch only.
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
const COVERAGE = [
  { ecosystem: "node", since: "2018-03-01T00:00:00Z", complete: true, pending_release: PENDING },
  { ecosystem: "npm", since: "2016-01-05T00:00:00Z", complete: true },
];

let w: World | undefined;
afterEach(async () => {
  await w?.cleanup();
  w = undefined;
});

async function setup(answer: unknown, inputs: Record<string, string> = {}): Promise<World> {
  w = await world({ inputs: { TOCSIN_COMMENT: "false", ...inputs } });
  await copyFile(FIXTURE, join(w.dir, "package-lock.json"));
  w.check = () => json(answer);
  return w;
}

const exec = (w: World) => run({ env: w.env, fetch: w.fetch, out: w.out });
const notes = (w: World) => w.stdout.filter((l) => l.startsWith("Note: "));

describe("tocsin GitHub Action with pending_release", () => {
  it("nothing affected: exit 0 and one Note line", async () => {
    const w = await setup({ checked: 2, affected: [], skipped: [], feed_cursor: 9, coverage: COVERAGE });
    expect(await exec(w)).toBe(0);
    expect(notes(w)).toEqual([NOTE]);
  });

  it("one affected item and fail-on affected: exit 1 and the Note line", async () => {
    const w = await setup({ checked: 2, affected: [AFFECTED], skipped: [], feed_cursor: 9, coverage: COVERAGE }, { TOCSIN_FAIL_ON: "affected" });
    expect(await exec(w)).toBe(1);
    expect(notes(w)).toEqual([NOTE]);
  });

  it("no pending_release: no Note line", async () => {
    const w = await setup({ checked: 2, affected: [], skipped: [], feed_cursor: 9, coverage: [COVERAGE[1]] });
    expect(await exec(w)).toBe(0);
    expect(notes(w)).toEqual([]);
  });
});
