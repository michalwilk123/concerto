import { expect, test } from "@playwright/test";

const DARK_SECONDARY = "rgb(26, 25, 27)";
const DARK_TERTIARY = "rgb(43, 41, 45)";
const DARK_ELEVATED = "rgb(50, 48, 53)";
const DARK_BORDER = "rgb(73, 71, 78)";
const DARK_MUTED_TEXT = "rgb(181, 178, 188)";

for (const rootTheme of ["light", "dark"] as const) {
  test(`the application shell stays dark when the workspace theme is ${rootTheme}`, async ({
    page,
  }) => {
    await page.addInitScript((theme) => {
      localStorage.setItem("concerto-theme", theme);
    }, rootTheme);

    await page.goto("/");

    await expect(page.locator("html")).toHaveAttribute("data-theme", rootTheme);

    const header = page.locator(".app-header");
    const sidebar = page.locator(".app-dashboard-sidebar");

    await expect(header).toHaveAttribute("data-theme-scope", "dark");
    await expect(sidebar).toBeVisible({ timeout: 30_000 });
    await expect(sidebar).toHaveAttribute("data-theme-scope", "dark");

    const headerBox = await header.boundingBox();
    const sidebarBox = await sidebar.boundingBox();
    const viewport = page.viewportSize();
    expect(headerBox?.height).toBe(64);
    expect(sidebarBox?.y).toBe(64);
    expect(sidebarBox && viewport && sidebarBox.y + sidebarBox.height).toBeLessThanOrEqual(
      viewport?.height ?? 0,
    );

    await expect
      .poll(() =>
        header.evaluate((element) => getComputedStyle(element).getPropertyValue("--bg-secondary")),
      )
      .toBe("#1a191b");
    await expect
      .poll(() => sidebar.evaluate((element) => getComputedStyle(element).backgroundColor))
      .toBe(DARK_SECONDARY);
    await expect
      .poll(() =>
        header
          .locator(".app-language-selector")
          .evaluate((element) => getComputedStyle(element).backgroundColor),
      )
      .toBe(DARK_TERTIARY);
    await expect
      .poll(() =>
        header
          .locator(".app-language-selector")
          .evaluate((element) => getComputedStyle(element).borderColor),
      )
      .toBe(DARK_BORDER);
    await expect
      .poll(() =>
        header
          .locator("button")
          .last()
          .evaluate((element) => getComputedStyle(element).backgroundColor),
      )
      .toBe(DARK_TERTIARY);

    const activeNavButton = sidebar.locator('button[aria-current="page"]').first();
    await expect
      .poll(() => activeNavButton.evaluate((element) => getComputedStyle(element).backgroundColor))
      .toBe(DARK_TERTIARY);

    const inactiveNavButton = sidebar
      .locator('nav button:not([aria-current="page"]):not([role="combobox"])')
      .first();
    await expect
      .poll(() => inactiveNavButton.evaluate((element) => getComputedStyle(element).color))
      .toBe(DARK_MUTED_TEXT);
    await inactiveNavButton.hover();
    await expect
      .poll(() =>
        inactiveNavButton.evaluate((element) => getComputedStyle(element).backgroundColor),
      )
      .toBe(DARK_ELEVATED);

    const groupSelect = sidebar.locator('[role="combobox"]');
    await expect(groupSelect).toBeVisible();
    await groupSelect.click();

    const selectSurface = page
      .locator('[data-theme-scope="dark"]')
      .filter({ has: page.locator('[role="option"]') });
    await expect(selectSurface).toBeVisible();
    await expect
      .poll(() => selectSurface.evaluate((element) => getComputedStyle(element).backgroundColor))
      .toBe(DARK_SECONDARY);

    await page.keyboard.press("Escape");
    await page.locator(".app-language-selector").hover();

    const tooltip = page
      .locator('[data-theme-scope="dark"]')
      .filter({ has: page.getByRole("tooltip") });
    await expect(tooltip).toBeVisible();
    await expect
      .poll(() => tooltip.evaluate((element) => getComputedStyle(element).backgroundColor))
      .toBe(DARK_SECONDARY);
  });
}
