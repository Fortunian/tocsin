# TCS-109 fixtures

No byte in these files was written by hand. The TCS-109 planning session
recorded each page (HTTP 200) on the build box on 2026-12-11T20:56Z (UTC). The
build session cut the files from those saved recordings with the rules of
`README.md`.

| File | Source URL | Recorded at | Full-file sha256 of the recording | Rule |
|---|---|---|---|---|
| `2026-12-09.tcs-109.html` | https://nodejs.org/en/blog/vulnerability/december-2026-security-releases | 2026-12-11T20:56Z | 4f7e8edcce45b9e0e2686144dc0148b5219dcddd718f49f363ca3a3ca3d75f8f | byte slice: the one `<main …>…</main>` element (81,349 of 343,285 bytes) |
| `2026-11-11.tcs-109.html` | https://nodejs.org/en/blog/vulnerability/november-2026-security-releases | 2026-12-11T20:56Z | d5ccda64e995430ea24dc52fa7f4e698170aa52cab7aaa3cf7a25b9aaaa6d1a1 | byte slice: the one `<main …>…</main>` element (75,948 of 328,589 bytes) |
| `index-since-2026-11.tcs-109.json` | https://nodejs.org/dist/index.json | 2026-12-11T20:56Z | 14a06218ecd5f75a27d942c72f45d890b6db4dc8fc28308bbb1b015ee5bbd178 | the `index.json` rule with the cut at `2026-11-01` (12 entries). The same script with the cut at `2026-07-01` holds every line of `index-since-2026-07.json`. |

Both posts put each CVE heading in an `<h3>` under an `<h2>`. The December
post has 17 rated CVE headings and names 8 older CVE ids in its text (25
distinct ids). The November post has 16 rated CVE headings.

The feed items of these two posts in `tests/ingest/node-runtime.tcs-109.test.ts`
copy the title, link and pubDate of the feed recorded in the same session
(https://nodejs.org/en/feed/vulnerability.xml).

Sha256 of the files in this directory:

- `2026-12-09.tcs-109.html`: 40f658ed6e1fad847b95be9caedfe37a2aa48246969a971cfca849e2260544e5
- `2026-11-11.tcs-109.html`: 322b94fc36bd0a346507a36a43eb3ceb0009b1372d3c2a7218e9f4ee31d385be
- `index-since-2026-11.tcs-109.json`: 2a0e105623ff1456d33cbb65fe39aa969f97cbd73448def49af683eba8ea2dab
