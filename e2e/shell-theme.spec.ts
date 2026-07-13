import { expect, test } from "@playwright/test";

const DARK_SECONDARY = "rgb(30, 30, 36)";
const DARK_TERTIARY = "rgb(40, 40, 48)";
const DARK_ELEVATED = "rgb(46, 46, 54)";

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
    await expect
      .poll(() =>
        header.evaluate((element) => getComputedStyle(element).getPropertyValue("--bg-secondary")),
      )
      .toBe("#1e1e24");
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
