import { test, expect } from '@playwright/test';

// These tests exercise the generated production site (vitepress preview), not the dev server.

test('deep link, reload, sidebar navigation and narrow layout', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', (response) => {
    if (response.url().startsWith('http://127.0.0.1:4175/') && response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
  });
  await page.goto('./getting-started');
  await expect(page.locator('h1')).toHaveText('Quick start');
  await page.reload();
  await expect(page.locator('h1')).toHaveText('Quick start');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  // Follow an in-content link; on narrow layouts the sidebar sits behind a menu button.
  await page.locator('.vp-doc').getByRole('link', { name: 'Conversations' }).first().click();
  await expect(page).toHaveURL(/\/conversation$/);
  await expect(page.locator('h1')).toHaveText('Conversations');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test('every screenshot on a content-heavy page loads', async ({ page }) => {
  await page.goto('./workspace-tools');
  await page.locator('.vp-doc img').last().scrollIntoViewIfNeeded();
  const images = page.locator('.vp-doc img');
  expect(await images.count()).toBeGreaterThan(2);
  await expect.poll(() => images.evaluateAll((all) => all.every((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0))).toBe(true);
});

test('local search opens from the keyboard and finds a page by its content', async ({ page }) => {
  await page.goto('./');
  // Wait until hydration installs the keyboard listener.
  await page.waitForFunction(() => Boolean((document.querySelector('#app') as HTMLElement & { __vue_app__?: unknown })?.__vue_app__));
  await page.keyboard.press('Control+k');
  const search = page.locator('#localsearch-input');
  await expect(search).toBeVisible();
  await search.fill('stop --force');
  await expect(page.locator('.VPLocalSearchBox .results')).toContainText('Troubleshooting');
  await search.press('ArrowDown');
  await search.press('Enter');
  await expect(page).toHaveURL(/\/(troubleshooting|reference\/cli)/);
  await page.keyboard.press('Escape');
});

test('dark mode toggles and persists across reload', async ({ page }) => {
  await page.goto('./introduction');
  await page.waitForFunction(() => Boolean((document.querySelector('#app') as HTMLElement & { __vue_app__?: unknown })?.__vue_app__));
  const html = page.locator('html');
  const before = await html.evaluate((el) => el.classList.contains('dark'));
  // The appearance switch lives in the nav bar on wide screens and in the navigation menu on narrow ones.
  const toggle = page.locator('.VPSwitchAppearance:visible').first();
  if (await toggle.count()) await toggle.click();
  else {
    await page.getByRole('button', { name: /mobile navigation/i }).click();
    await page.locator('.VPNavScreen .VPSwitchAppearance').click();
  }
  await expect.poll(() => html.evaluate((el) => el.classList.contains('dark'))).toBe(!before);
  await page.reload();
  await expect.poll(() => html.evaluate((el) => el.classList.contains('dark'))).toBe(!before);
});

test('edit link points at the source file and code blocks are copyable', async ({ page }) => {
  await page.goto('./getting-started');
  const edit = page.locator('.edit-link a');
  await expect(edit).toHaveAttribute('href', 'https://github.com/chengzhiyi/pi-webapp/edit/main/website/en/getting-started.md');
  await expect(page.locator('.vp-doc div[class*="language-"] button.copy').first()).toBeAttached();
});

test('language switch keeps the page: English to Chinese and back, with Chinese search', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('./getting-started');
  await expect(page.locator('h1')).toHaveText('Quick start');
  // On wide screens the language menu is in the nav bar; on narrow ones it is inside the navigation menu.
  const switchTo = async (name: string) => {
    const bar = page.locator('.VPNavBarTranslations');
    if (await bar.isVisible()) {
      await bar.locator('button').click();
      await bar.getByRole('link', { name, exact: true }).click();
    } else {
      await page.getByRole('button', { name: /mobile navigation/i }).click();
      await page.locator('.VPNavScreen').getByRole('link', { name, exact: true }).click();
    }
  };
  await switchTo('简体中文');
  await expect(page).toHaveURL(/\/zh\/getting-started$/);
  await expect(page.locator('h1')).toHaveText('快速开始');
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  // Chinese screenshots (the Chinese-interface set) load on the Chinese page.
  await page.locator('.vp-doc img').last().scrollIntoViewIfNeeded();
  const images = page.locator('.vp-doc img');
  await expect.poll(() => images.evaluateAll((all) => all.length > 0 && all.every((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0))).toBe(true);
  expect(await images.first().getAttribute('src')).toContain('/images/zh/');

  // Chinese substring search works without spaces between words.
  await page.waitForFunction(() => Boolean((document.querySelector('#app') as HTMLElement & { __vue_app__?: unknown })?.__vue_app__));
  await page.keyboard.press('Control+k');
  const search = page.locator('#localsearch-input');
  await expect(search).toBeVisible();
  await search.fill('访问令牌');
  await expect(page.locator('.VPLocalSearchBox .results')).toContainText('安全与隐私');
  await search.press('Escape');

  await switchTo('English');
  await expect(page).toHaveURL(/\/getting-started$/);
  await expect(page.locator('h1')).toHaveText('Quick start');
  expect(errors).toEqual([]);
});

test('the Chinese edit link points at the Chinese source file', async ({ page }) => {
  await page.goto('./zh/troubleshooting');
  await expect(page.locator('h1')).toHaveText('排错');
  await expect(page.locator('.edit-link a')).toHaveAttribute('href', 'https://github.com/chengzhiyi/pi-webapp/edit/main/website/zh/troubleshooting.md');
});

test('home page: install command, studio stage, workbench tabs and the Chinese home', async ({ page }) => {
  await page.goto('./');
  await expect(page.locator('.home-install code')).toHaveText('npx pi-webapp');
  // Hero interactive studio stage defaults to 3D Stage and switches cleanly across all 5 official plugins.
  await expect(page.locator('.studio-dock button')).toHaveCount(5);
  const studioImg = page.locator('.studio-viewport img');
  await expect(studioImg).toHaveAttribute('src', /\/images\/stage-3d\.webp$/);
  await page.locator('.studio-dock').getByRole('tab', { name: 'OpenPencil' }).click();
  await expect(studioImg).toHaveAttribute('src', /\/images\/openpencil\.webp$/);
  await page.locator('.studio-dock').getByRole('tab', { name: 'Video' }).click();
  await expect(studioImg).toHaveAttribute('src', /\/images\/video-studio\.webp$/);

  // Built-in workbench tabs switch cleanly.
  const image = page.locator('.home-window img');
  await page.locator('.home-tabs').getByRole('tab', { name: 'Terminal' }).click();
  await expect(image).toHaveAttribute('src', /\/images\/terminal\.webp$/);
  await page.locator('.home-tabs').getByRole('tab', { name: /\/tree branches/ }).click();
  await expect(image).toHaveAttribute('src', /\/images\/session-tree\.webp$/);
  await expect(page.locator('.bento-card')).toHaveCount(5);
  await expect(page.locator('.home-way')).toHaveCount(3);
  await expect(page.locator('.home-cta-cmd-box')).toContainText('npx pi-webapp');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await page.goto('./zh/');
  await expect(page.locator('.home-install-box button').first()).toContainText('复制');
  await expect(page.locator('.studio-viewport img')).toHaveAttribute('src', /\/images\/zh\/stage-3d\.webp$/);
  await page.locator('.studio-dock').getByRole('tab', { name: /Video/ }).click();
  await expect(page.locator('.studio-viewport img')).toHaveAttribute('src', /\/images\/zh\/video-studio\.webp$/);
  await page.locator('.home-tabs').getByRole('tab', { name: '真实终端' }).click();
  await expect(page.locator('.home-window img')).toHaveAttribute('src', /\/images\/zh\/terminal\.webp$/);
});

test('desktop download panel renders R2 manifest, GitHub API fallback, and static build fallback', async ({ page }) => {
  await page.route('https://dl.emath.top/latest/desktop-release.json', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        schemaVersion: 2,
        version: '0.1.60',
        build: 20,
        tag: 'desktop-v0.1.60-b20',
        targets: [
          {
            target: 'mac-arm64',
            platform: 'darwin',
            arch: 'arm64',
            asset: { name: 'pi-0.1.60-desktop.20-mac-arm64.dmg', bytes: 228464176, sha256: 'a'.repeat(64) },
          },
          {
            target: 'mac-x64',
            platform: 'darwin',
            arch: 'x64',
            asset: { name: 'pi-0.1.60-desktop.20-mac-x64.dmg', bytes: 230000000, sha256: 'c'.repeat(64) },
          },
          {
            target: 'win-x64',
            platform: 'win32',
            arch: 'x64',
            asset: { name: 'pi-0.1.60-desktop.20-win-x64.exe', bytes: 187413070, sha256: 'b'.repeat(64) },
          },
          {
            target: 'linux-x64',
            platform: 'linux',
            arch: 'x64',
            asset: { name: 'pi-0.1.60-desktop.20-linux-x86_64.AppImage', bytes: 195000000, sha256: 'd'.repeat(64) },
          },
        ],
      }),
    }),
  );

  // Home page exposes an OS-detected direct download button and top-nav Download entry.
  await page.goto('./zh/');
  await expect(page.locator('.home-btn-download').first()).toHaveAttribute(
    'href',
    /^https:\/\/dl\.emath\.top\/releases\/desktop-v0\.1\.60-b20\/pi-0\.1\.60-desktop\.20-/,
  );
  await expect(page.locator('.home-download-meta a')).toHaveAttribute('href', /\/zh\/desktop$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await page.goto('./zh/desktop');
  await expect(page.locator('.desktop-dl-version')).toHaveText('pi v0.1.60 · desktop 20');
  await expect(page.locator('.desktop-dl-hero a.primary')).toHaveAttribute(
    'href',
    /^https:\/\/dl\.emath\.top\/releases\/desktop-v0\.1\.60-b20\/pi-0\.1\.60-desktop\.20-/,
  );
  await expect(page.locator('.desktop-dl-card')).toHaveCount(4);
  await expect(page.locator('.desktop-dl-card a.primary').first()).toHaveAttribute(
    'href',
    'https://dl.emath.top/releases/desktop-v0.1.60-b20/pi-0.1.60-desktop.20-mac-arm64.dmg',
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  // When R2 mirror fails, falls back to GitHub Releases API and keeps direct download links.
  await page.unroute('https://dl.emath.top/latest/desktop-release.json');
  await page.route('https://dl.emath.top/latest/desktop-release.json', (route) => route.abort('failed'));
  await page.route('https://api.github.com/repos/chengzhiyi/pi-webapp/releases?per_page=10', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          tag_name: 'desktop-v0.1.65-b22',
          draft: false,
          prerelease: true,
          assets: [
            { name: 'pi-0.1.65-desktop.22-mac-arm64.dmg', size: 229000000 },
            { name: 'pi-0.1.65-desktop.22-mac-x64.dmg', size: 231000000 },
            { name: 'pi-0.1.65-desktop.22-win-x64.exe', size: 188000000 },
            { name: 'pi-0.1.65-desktop.22-linux-x86_64.AppImage', size: 196000000 },
          ],
        },
      ]),
    }),
  );

  await page.goto('./desktop');
  await expect(page.locator('.desktop-dl-version')).toHaveText('pi v0.1.65 · desktop 22');
  await expect(page.locator('.desktop-dl-notice')).toBeVisible();
  await expect(page.locator('.desktop-dl-hero a.primary')).toHaveAttribute(
    'href',
    /^https:\/\/github\.com\/chengzhiyi\/pi-webapp\/releases\/download\/desktop-v0\.1\.65-b22\/pi-0\.1\.65-desktop\.22-/,
  );
  await expect(page.locator('.desktop-dl-card a.primary').first()).toHaveAttribute(
    'href',
    'https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.65-b22/pi-0.1.65-desktop.22-mac-arm64.dmg',
  );

  // When both R2 and GitHub API fail, build-time metadata still keeps one-click installer downloads working.
  await page.unroute('https://api.github.com/repos/chengzhiyi/pi-webapp/releases?per_page=10');
  await page.route('https://api.github.com/repos/chengzhiyi/pi-webapp/releases?per_page=10', (route) => route.abort('failed'));

  await page.goto('./desktop');
  await expect(page.locator('.desktop-dl-notice')).toBeVisible();
  await expect(page.locator('.desktop-dl-card')).toHaveCount(4);
  await expect(page.locator('.desktop-dl-hero a.primary')).toHaveAttribute(
    'href',
    /^https:\/\/github\.com\/chengzhiyi\/pi-webapp\/releases\/download\/desktop-v\d+\.\d+\.\d+-b\d+\/pi-/,
  );
  await expect(page.locator('.desktop-dl-card a.primary').first()).toHaveAttribute(
    'href',
    /^https:\/\/github\.com\/chengzhiyi\/pi-webapp\/releases\/download\/desktop-v\d+\.\d+\.\d+-b\d+\/pi-.*-mac-arm64\.dmg$/,
  );
  await expect(page.locator('.desktop-dl-notice a')).toHaveAttribute(
    'href',
    'https://github.com/chengzhiyi/pi-webapp/releases',
  );
});
