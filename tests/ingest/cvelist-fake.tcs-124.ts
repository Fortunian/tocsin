// Test-mode fake for the cvelistV5 seam (src/ingest/cvelist-client.ts).
// It answers from a URL -> answer map built from the real fixtures in
// tests/fixtures/cvelist/ (README.md there says where each one came from),
// records every call, and throws on an unmapped URL, so a test that uses it
// makes 0 network calls. It is the GitHub fake of TCS-41 with cvelist routes.
import { commitsUrl, commitUrl, CVELIST_RAW, recordPath } from "../../src/ingest/cvelist-client";
import commitJson from "../fixtures/cvelist/commit-bf7bc25ffe.json?raw";
import commitsPageJson from "../fixtures/cvelist/commits-page.json?raw";
import cve202123017 from "../fixtures/cvelist/CVE-2021-23017.json?raw";
import cve20247347 from "../fixtures/cvelist/CVE-2024-7347.json?raw";
import cve2026152084 from "../fixtures/cvelist/CVE-2026-152084.json?raw";
import cve202679062 from "../fixtures/cvelist/CVE-2026-79062.json?raw";
import derived7347 from "../fixtures/cvelist/derived-CVE-2024-7347-plus-openssl.json?raw";
import { createGhFake, type GhAnswer, type GhFake } from "./github-fake.tcs-41";

export const RECORDS = {
  nginx7347: cve20247347,
  nginxFreeText23017: cve202123017,
  onlyoffice152084: cve2026152084,
  mediatek79062: cve202679062,
  twoProducts7347: derived7347,
} as const;

// The real commit list: newest first, 3 commits.
export const COMMITS = JSON.parse(commitsPageJson) as { sha: string; commit: { committer: { date: string } } }[];
export const [NEWEST, MIDDLE, OLDEST] = COMMITS.map((c) => ({ sha: c.sha, date: c.commit.committer.date }));

// The real commit bf7bc25ffe, with its sha and files[] replaced. The real file
// list names 2026 records this folder does not hold, so a test commit lists
// the paths of the fixture records instead. The other fields stay real.
export function commitWith(sha: string, files: { filename: string; status: string }[]): string {
  const c = JSON.parse(commitJson) as Record<string, unknown>;
  return JSON.stringify({ ...c, sha, files });
}

export const path = recordPath;
export const rawUrl = (ref: string, cveId: string) => `${CVELIST_RAW}/${ref}/${recordPath(cveId)}`;
export const listUrl = (since?: string) => commitsUrl(since, 100);
export { commitUrl };

export const HOSTS = new Set(["api.github.com", "raw.githubusercontent.com"]);

export type CvelistRoutes = Record<string, string | GhAnswer>;

// The standard upstream state: OLDEST is the stored cursor; MIDDLE adds the
// two-product record (nginx + OpenSSL + NGINX Plus) and the ONLYOFFICE record,
// plus delta.json and a removed record that must not be read; NEWEST adds the
// free-text nginx record and the MediaTek record.
export function standardRoutes(): CvelistRoutes {
  return {
    [listUrl(OLDEST.date)]: commitsPageJson,
    [commitUrl(MIDDLE.sha)]: commitWith(MIDDLE.sha, [
      { filename: "cves/delta.json", status: "modified" },
      { filename: path("CVE-2026-152084"), status: "added" },
      { filename: path("CVE-2024-7347"), status: "modified" },
      { filename: path("CVE-2024-9999"), status: "removed" },
    ]),
    [commitUrl(NEWEST.sha)]: commitWith(NEWEST.sha, [
      { filename: path("CVE-2026-79062"), status: "added" },
      { filename: path("CVE-2021-23017"), status: "modified" },
      { filename: "cves/deltaLog.json", status: "modified" },
    ]),
    [rawUrl(MIDDLE.sha, "CVE-2024-7347")]: RECORDS.twoProducts7347,
    [rawUrl(MIDDLE.sha, "CVE-2026-152084")]: RECORDS.onlyoffice152084,
    [rawUrl(NEWEST.sha, "CVE-2021-23017")]: RECORDS.nginxFreeText23017,
    [rawUrl(NEWEST.sha, "CVE-2026-79062")]: RECORDS.mediatek79062,
  };
}

export function createCvelistFake(routes: CvelistRoutes): GhFake {
  return createGhFake(routes);
}
