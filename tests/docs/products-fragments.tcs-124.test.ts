import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// TCS-124: docs/API.md has the line `<!-- include docs/api/products -->` under
// "### Check". scripts/gen-docs.mjs replaces it with the files of
// docs/api/products/*.md in name order, so each product wave edits only its
// own fragment file.
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const MARKER = "<!-- include docs/api/products -->";

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

// Copies the generator and its inputs to a scratch dir, runs it as shipped
// (`node scripts/gen-docs.mjs`) and returns the generated /docs module.
function renderScratch(extra: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "tocsin-docs-"));
  scratch.push(dir);
  for (const p of ["scripts/gen-docs.mjs", "docs/API.md", "docs/LAUNCH_POST.md", "docs/api/products"]) {
    cpSync(join(ROOT, p), join(dir, p), { recursive: true });
  }
  mkdirSync(join(dir, "site"), { recursive: true });
  for (const [rel, text] of Object.entries(extra)) writeFileSync(join(dir, rel), text);
  execFileSync(process.execPath, [join(dir, "scripts/gen-docs.mjs")], { cwd: dir, stdio: "pipe" });
  return readFileSync(join(dir, "site/docs.generated.ts"), "utf8");
}

describe("docs/api/products fragments", () => {
  it("docs/API.md carries the include marker under ### Check", () => {
    const api = read("docs/API.md");
    const check = api.indexOf("### Check");
    const marker = api.indexOf(MARKER);
    expect(check).toBeGreaterThan(-1);
    expect(marker).toBeGreaterThan(check);
    expect(marker).toBeLessThan(api.indexOf("### Status"));
  });

  it("the committed /docs page renders the 01 fragment heading in place of the marker", () => {
    const html = read("site/docs.generated.ts");
    expect(html).toContain('<h3 id=\\"self-hosted-products\\">Self-hosted products</h3>');
    expect(html).toContain("unknown_product");
    expect(html).not.toContain("include docs/api/products");
  });

  it("a new fragment file in a scratch copy shows up in the output, after 01", () => {
    const html = renderScratch({ "docs/api/products/99-scratch.md": "### Scratch fragment zq7\n\nScratch body zq7.\n" });
    const first = html.indexOf("Self-hosted products");
    const added = html.indexOf("Scratch fragment zq7");
    expect(first).toBeGreaterThan(-1);
    expect(added).toBeGreaterThan(first);
    expect(html).toContain("Scratch body zq7.");
    // The fragments sit inside the Check section, before Status.
    expect(added).toBeLessThan(html.indexOf('id=\\"status\\"'));
  });
});
