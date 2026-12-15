import { expect, test, type Page } from "@playwright/test";

// TCS-129: the infrastructure section and page at desktop and phone widths.
async function noHorizontalScroll(page: Page): Promise<void> {
  const [scrollWidth, clientWidth] = (await page.evaluate("[document.documentElement.scrollWidth, document.documentElement.clientWidth]")) as [number, number];
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`landing infrastructure section at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Tocsin for infrastructure" })).toBeVisible();
    const link = page.getByRole("link", { name: /Tocsin for infrastructure: the product list/ });
    await expect(link).toBeVisible();
    await noHorizontalScroll(page);
    await link.click();
    await expect(page).toHaveURL(/\/docs\/infrastructure$/);
    await expect(page.getByRole("heading", { level: 1, name: "Tocsin for infrastructure" })).toBeVisible();
    await noHorizontalScroll(page);
  });
}
