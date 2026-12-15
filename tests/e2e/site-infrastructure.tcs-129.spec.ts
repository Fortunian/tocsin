import { expect, test } from "@playwright/test";

// TCS-129: the infrastructure section and docs page at 1440 and 390 px.
for (const width of [1440, 390]) {
  test(`landing infrastructure section is visible at ${width} px with no body scroll`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    const h = page.locator("#infrastructure");
    await h.scrollIntoViewIfNeeded();
    await expect(h).toBeVisible();
    await expect(page.locator('a[href="/docs/infrastructure"]').first()).toBeVisible();
    const over = (await page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")) as number;
    expect(over).toBeLessThanOrEqual(0);
  });

  test(`docs/infrastructure renders at ${width} px with no body scroll`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await page.locator('a[href="/docs/infrastructure"]').first().click();
    await expect(page.getByRole("heading", { level: 1, name: "Tocsin for infrastructure" })).toBeVisible();
    const over = (await page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")) as number;
    expect(over).toBeLessThanOrEqual(0);
  });
}
