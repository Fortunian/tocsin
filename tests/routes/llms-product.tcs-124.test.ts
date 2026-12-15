import { describe, expect, it } from "vitest";
import { get } from "./seed.tcs-3";

// TCS-124 T10: /llms.txt tells an agent how to check a self-hosted product.
describe("/llms.txt product check (TCS-124, production entry src/index.ts)", () => {
  it("shows a product dependency example in the check section", async () => {
    const res = await get("/llms.txt", "192.0.2.224");
    expect(res.status).toBe(200);
    const text = await res.text();
    const section = text.slice(text.indexOf("## Check your dependencies"), text.indexOf("## One advisory"));
    expect(section).toContain('"ecosystem":"product"');
    expect(section).toContain('{"dependencies":[{"ecosystem":"product","name":"nginx","version":"1.25.3"}]}');
    expect(section).toContain("unknown_product");
  });
});
