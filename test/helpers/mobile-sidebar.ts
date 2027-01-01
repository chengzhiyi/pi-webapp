import type { Page } from "@playwright/test";

/** Below MOBILE_BREAKPOINT (767px) the collapsed 56px sidebar rail hides to 0px;
 * open the navigation drawer before clicking sidebar-owned items (Plugins, Pi Settings). */
export async function ensureSidebarVisible(page: Page): Promise<void> {
  if ((page.viewportSize()?.width ?? 1440) >= 767) return;
  if ((await page.locator("[data-sidebar-drawer]").count()) > 0) return;
  await page.locator("[data-sidebar-toggle]").click();
}
