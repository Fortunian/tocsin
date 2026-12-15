import { describe, expect, it } from "vitest";
import { get } from "./seed.tcs-3";

// TCS-129: "Tocsin for infrastructure" on the landing page, the generated docs
// page at /docs/infrastructure, its link from /docs, and the llms.txt line.
// All through the production entry.
const ip = "198.51.100.129";

describe("Tocsin for infrastructure", () => {
  it("the landing page has the section, a product curl example and the link to the docs page", async () => {
    const res = await get("/", ip);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<h2>Tocsin for infrastructure</h2>");
    expect(html).toContain('href="/docs/infrastructure"');
    expect(html).toMatch(/&quot;ecosystem&quot;:&quot;product&quot;,&quot;name&quot;:&quot;nginx&quot;/);
    // The client copy stays in place, before the new section.
    expect(html.indexOf("Security advisories, built for agents.")).toBeLessThan(html.indexOf("Tocsin for infrastructure"));
    expect(html.indexOf("Tocsin for infrastructure")).toBeLessThan(html.indexOf("<h2>Latest</h2>"));
  });

  it("GET /docs/infrastructure is 200 HTML from docs/INFRASTRUCTURE.md and links the sources", async () => {
    const res = await get("/docs/infrastructure", ip);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/html/);
    const html = await res.text();
    expect(html).toMatch(/<h1[^>]*>Tocsin for infrastructure<\/h1>/);
    for (const href of ["https://github.com/CVEProject/cvelistV5", "https://nvd.nist.gov/developers/vulnerabilities", "https://www.cisa.gov/known-exploited-vulnerabilities-catalog"]) {
      expect(html).toContain(`href="${href}"`);
    }
  });

  it("/docs links the infrastructure page", async () => {
    expect(await (await get("/docs", ip)).text()).toContain('href="/docs/infrastructure"');
  });

  it("/llms.txt names the infrastructure page", async () => {
    const txt = await (await get("/llms.txt", ip)).text();
    expect(txt).toContain("Tocsin for infrastructure");
    expect(txt).toContain("https://tocsin.sh/docs/infrastructure");
  });
});
