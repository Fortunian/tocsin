// The cvelistV5 seam (TCS-124): the only file that reads the
// CVEProject/cvelistV5 URLs. The fetch function is injected (IngestContext.fetch),
// so tests pass the fake in tests/ingest/cvelist-fake.tcs-124.ts.
//
// Feed (plan ASSUMPTIONS A1): one upstream run is one commit of the official
// repo. The commit list gives the runs since a time, the commit gives its
// changed files, and the raw URL at that commit gives each CVE 5 record.
// The README of tests/fixtures/cvelist/ records the live URLs and format.
import { GithubHttpError, nextLink } from "./github-advisories";

export const CVELIST_API = "https://api.github.com/repos/CVEProject/cvelistV5";
export const CVELIST_RAW = "https://raw.githubusercontent.com/CVEProject/cvelistV5";
const API_ORIGIN = "https://api.github.com";

export class CvelistFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CvelistFormatError";
  }
}

export interface CommitRef {
  sha: string;
  // The committer date (ISO 8601).
  date: string;
}

export interface CommitFile {
  filename: string;
  status: string;
}

function apiHeaders(token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/vnd.github+json", "User-Agent": "tocsin.sh", "X-GitHub-Api-Version": "2022-11-28" };
  if (token !== undefined && token.trim() !== "") headers.Authorization = `Bearer ${token.trim()}`;
  return headers;
}

async function getJson(fetchFn: typeof fetch, url: string, headers: Record<string, string>): Promise<{ body: unknown; link: string | null }> {
  const res = await fetchFn(url, { headers });
  if (!res.ok) throw new GithubHttpError(res.status, url);
  let body: unknown;
  try {
    body = JSON.parse(await res.text());
  } catch {
    throw new CvelistFormatError(`${url}: answer is not JSON`);
  }
  return { body, link: res.headers.get("Link") };
}

function commitRef(x: unknown, url: string): CommitRef {
  const c = x as { sha?: unknown; commit?: { committer?: { date?: unknown } } } | null;
  const sha = c?.sha;
  const date = c?.commit?.committer?.date;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha) || typeof date !== "string") {
    throw new CvelistFormatError(`${url}: a commit has no sha or committer date`);
  }
  return { sha, date };
}

export function commitsUrl(since: string | undefined, perPage: number): string {
  return since === undefined ? `${CVELIST_API}/commits?per_page=${perPage}` : `${CVELIST_API}/commits?since=${encodeURIComponent(since)}&per_page=${perPage}`;
}

// The commits since `since` (all of them when undefined), newest first as
// GitHub serves them, over at most `maxPages` pages. `more` is true when a
// next page was left unread.
export async function listCommits(
  fetchFn: typeof fetch,
  token: string | undefined,
  since: string | undefined,
  perPage: number,
  maxPages: number,
): Promise<{ commits: CommitRef[]; more: boolean }> {
  const commits: CommitRef[] = [];
  let url: string | undefined = commitsUrl(since, perPage);
  for (let page = 0; url !== undefined && page < maxPages; page++) {
    const { body, link } = await getJson(fetchFn, url, apiHeaders(token));
    if (!Array.isArray(body)) throw new CvelistFormatError(`${url}: commit list is not a JSON array`);
    for (const c of body) commits.push(commitRef(c, url));
    url = nextLink(link, API_ORIGIN);
  }
  return { commits, more: url !== undefined };
}

export function commitUrl(sha: string): string {
  return `${CVELIST_API}/commits/${sha}`;
}

// The changed files of one commit, over at most `maxPages` pages (GitHub
// pages the file list of a large commit with a Link header). `more` is true
// when a next page was left unread.
export async function commitFiles(fetchFn: typeof fetch, token: string | undefined, sha: string, maxPages: number): Promise<{ files: CommitFile[]; more: boolean }> {
  const files: CommitFile[] = [];
  let url: string | undefined = commitUrl(sha);
  for (let page = 0; url !== undefined && page < maxPages; page++) {
    const { body, link } = await getJson(fetchFn, url, apiHeaders(token));
    const list = (body as { files?: unknown } | null)?.files;
    if (!Array.isArray(list)) throw new CvelistFormatError(`${url}: commit has no files array`);
    for (const f of list) {
      const { filename, status } = (f ?? {}) as { filename?: unknown; status?: unknown };
      if (typeof filename !== "string" || typeof status !== "string") throw new CvelistFormatError(`${url}: a file has no filename or status`);
      files.push({ filename, status });
    }
    url = nextLink(link, API_ORIGIN);
  }
  return { files, more: url !== undefined };
}

const RECORD_PATH = /^cves\/\d{4}\/\d+xxx\/CVE-\d{4}-\d{4,}\.json$/;

// The CVE record paths of a commit's files, sorted: every added or modified
// cves/<year>/<n>xxx/CVE-*.json. delta.json, deltaLog.json and removed files
// are dropped.
export function recordPaths(files: CommitFile[]): string[] {
  return files
    .filter((f) => f.status !== "removed" && RECORD_PATH.test(f.filename))
    .map((f) => f.filename)
    .sort();
}

// The repo path of one CVE id: CVE-2024-7347 -> cves/2024/7xxx/CVE-2024-7347.json.
export function recordPath(cveId: string): string {
  const m = /^CVE-(\d{4})-(\d{4,})$/.exec(cveId);
  if (!m) throw new CvelistFormatError(`${cveId} is not a CVE id`);
  return `cves/${m[1]}/${Math.floor(Number(m[2]) / 1000)}xxx/${cveId}.json`;
}

export function recordUrl(ref: string, path: string): string {
  return `${CVELIST_RAW}/${ref}/${path}`;
}

// One CVE 5 record at `ref` (a commit sha, or "main" for a seed id). The raw
// host needs no token, so none is sent there.
export async function fetchRecord(fetchFn: typeof fetch, ref: string, path: string): Promise<unknown> {
  const url = recordUrl(ref, path);
  const { body } = await getJson(fetchFn, url, { "User-Agent": "tocsin.sh" });
  return body;
}
