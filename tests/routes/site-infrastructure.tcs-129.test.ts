import { describe, expect, it } from "vitest";
import { get } from "./seed.tcs-3";

// TCS-129: the "Tocsin for infrastructure" surfaces through the production entry.
const ip = "198.51.100.129";

describe("Tocsin for infrastructure (TCS-129)", () => {
  it("the landing page has the section and links the docs page", async () => {
    const res = await get("/", ip);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<h2 id="infrastructure">Tocsin for infrastructure</h2>');
    expect(html).toContain('href="/docs/infrastructure"');
    expect(html).toContain("/v1/watchlists/&lt;id&gt;/stack");
  });

  it("/docs/infrastructure answers 200 with the generated page", async () => {
    const res = await get("/docs/infrastructure", ip);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<h1 id=\"tocsin-for-infrastructure\">Tocsin for infrastructure</h1>");
    expect(html).toContain("https://nvd.nist.gov/developers/vulnerabilities");
    expect(html).toContain("https://github.com/CVEProject/cvelistV5");
  });

  it("/llms.txt names the infrastructure capability", async () => {
    const res = await get("/llms.txt", ip);
    const text = await res.text();
    expect(text).toContain("## Infrastructure (products)");
    expect(text).toContain("https://tocsin.sh/docs/infrastructure");
  });
});
