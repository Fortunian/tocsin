// contract-test
import { describe, expect, it } from "vitest";
import { GithubHttpError } from "../../src/ingest/github-advisories";
import { commitFiles, fetchRecord, listCommits, recordPath, recordPaths } from "../../src/ingest/cvelist-client";

// Real-vendor contract suite for the cvelistV5 seam (BH-7563 rule 4, TCS-124).
// Off the PR path: `npm run test:contract` (TOCSIN_CONTRACT=1) runs it on main
// and nightly through .github/workflows/mail-contract.yml. It refuses to run
// unless TOCSIN_CONTRACT=1. The calls are free public GETs through the seam's
// own functions; GITHUB_TOKEN is used when set. A network error, a 5xx, a 403
// or a 429 (rate limit) is a vendor failure: skip plus an alert line.

const ENABLED = process.env.TOCSIN_CONTRACT === "1";
const TOKEN = process.env.GITHUB_TOKEN;
// A stable, published CVE id that the repo keeps at a fixed path.
const KNOWN_CVE = "CVE-2024-7347";

type Skip = (note?: string) => never;

function vendorFailure(err: unknown, skip: Skip): never {
  const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  console.error(JSON.stringify({ lane: "cvelist-contract", alert: "vendor_failure", vendor: "cvelistV5", err: detail }));
  return skip(`vendor failure: ${detail}`);
}

// Runs one seam call. A transport error or a vendor-side HTTP status is a skip;
// a format error (the shape changed) stays a failure.
async function vendor<T>(call: () => Promise<T>, skip: Skip): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof GithubHttpError && (err.status >= 500 || err.status === 403 || err.status === 429)) return vendorFailure(err, skip);
    // undici reports a transport error (DNS, TLS, refused) as TypeError "fetch failed".
    if (err instanceof TypeError && err.message === "fetch failed") return vendorFailure(err, skip);
    throw err;
  }
}

describe.skipIf(!ENABLED)("cvelistV5 (real vendor)", () => {
  it("C1: the commit list gives commits with a 40-hex sha and an ISO committer date", async ({ skip }) => {
    const { commits } = await vendor(() => listCommits(fetch, TOKEN, undefined, 5, 1), skip);
    expect(commits.length).toBeGreaterThanOrEqual(1);
    for (const c of commits) {
      expect(c.sha).toMatch(/^[0-9a-f]{40}$/);
      expect(Number.isNaN(Date.parse(c.date))).toBe(false);
    }
  });

  it("C2: a recent commit has a files[] list with filename and status, and CVE record paths", async ({ skip }) => {
    const { commits } = await vendor(() => listCommits(fetch, TOKEN, undefined, 10, 1), skip);
    let paths: string[] = [];
    for (const c of commits) {
      const { files } = await vendor(() => commitFiles(fetch, TOKEN, c.sha, 1), skip);
      for (const f of files) {
        expect(typeof f.filename).toBe("string");
        expect(typeof f.status).toBe("string");
      }
      paths = recordPaths(files);
      if (paths.length > 0) break;
    }
    // The upstream bot commits CVE record changes several times an hour.
    expect(paths.length).toBeGreaterThanOrEqual(1);
    for (const p of paths) expect(p).toMatch(/^cves\/\d{4}\/\d+xxx\/CVE-\d{4}-\d{4,}\.json$/);
  });

  it("C3: the raw record of a known CVE id has cveMetadata.cveId equal to the id", async ({ skip }) => {
    const record = (await vendor(() => fetchRecord(fetch, "main", recordPath(KNOWN_CVE)), skip)) as {
      dataType?: string;
      cveMetadata?: { cveId?: string; state?: string };
      containers?: { cna?: unknown };
    };
    expect(record.dataType).toBe("CVE_RECORD");
    expect(record.cveMetadata?.cveId).toBe(KNOWN_CVE);
    expect(record.cveMetadata?.state).toBe("PUBLISHED");
    expect(record.containers?.cna).toBeTypeOf("object");
  });
});
