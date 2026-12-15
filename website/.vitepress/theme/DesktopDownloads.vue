<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useData, withBase } from 'vitepress';
import {
  GITHUB_RELEASES,
  formatMegabytes,
  githubAssetUrl,
  useDesktopRelease,
  type DesktopTargetId,
} from './useDesktopRelease';

const { lang } = useData();
const zh = computed(() => lang.value.startsWith('zh'));
const href = (path: string) => withBase(`${zh.value ? '/zh' : ''}${path}`);

const {
  manifest,
  source,
  mirrorState,
  detectedTarget,
  orderedTargets,
  primaryTarget,
  primaryDownloadUrl,
  checksumsUrl,
  githubReleaseUrl,
  retryMirror,
} = useDesktopRelease();

type InstallTab = 'macos' | 'windows' | 'linux' | 'arch';
const activeTab = ref<InstallTab>('macos');
const tabTouched = ref(false);

watch(
  detectedTarget,
  (target) => {
    if (tabTouched.value || !target) return;
    if (target === 'win-x64') activeTab.value = 'windows';
    else if (target === 'linux-x64') activeTab.value = 'linux';
    else activeTab.value = 'macos';
  },
  { immediate: true },
);

function selectTab(tab: InstallTab) {
  tabTouched.value = true;
  activeTab.value = tab;
}

const copiedKey = ref<string | null>(null);

async function copyText(text: string, key: string) {
  try {
    await navigator.clipboard.writeText(text);
    copiedKey.value = key;
    setTimeout(() => {
      if (copiedKey.value === key) copiedKey.value = null;
    }, 1600);
  } catch {
    /* Clipboard unavailable. */
  }
}

const heroTarget = computed(() => primaryTarget.value ?? orderedTargets.value[0] ?? null);

const targetMeta = computed<
  Record<
    string,
    {
      os: 'mac' | 'win' | 'linux';
      name: string;
      arch: string;
      heroLabel: string;
      ext: string;
    }
  >
>(() =>
  zh.value
    ? {
        'mac-arm64': {
          os: 'mac',
          name: 'macOS',
          arch: 'Apple 芯片 (M1 / M2 / M3 / M4)',
          heroLabel: '下载 macOS (Apple 芯片)',
          ext: '.dmg',
        },
        'mac-x64': {
          os: 'mac',
          name: 'macOS',
          arch: 'Intel 处理器',
          heroLabel: '下载 macOS (Intel)',
          ext: '.dmg',
        },
        'win-x64': {
          os: 'win',
          name: 'Windows',
          arch: '64 位安装程序 (x64)',
          heroLabel: '下载 Windows 版',
          ext: '.exe',
        },
        'linux-x64': {
          os: 'linux',
          name: 'Linux',
          arch: 'AppImage 便携包 (x86_64)',
          heroLabel: '下载 Linux 版',
          ext: '.AppImage',
        },
      }
    : {
        'mac-arm64': {
          os: 'mac',
          name: 'macOS',
          arch: 'Apple Silicon (M1 / M2 / M3 / M4)',
          heroLabel: 'Download for macOS (Apple Silicon)',
          ext: '.dmg',
        },
        'mac-x64': {
          os: 'mac',
          name: 'macOS',
          arch: 'Intel processor',
          heroLabel: 'Download for macOS (Intel)',
          ext: '.dmg',
        },
        'win-x64': {
          os: 'win',
          name: 'Windows',
          arch: '64-bit installer (x64)',
          heroLabel: 'Download for Windows',
          ext: '.exe',
        },
        'linux-x64': {
          os: 'linux',
          name: 'Linux',
          arch: 'Portable AppImage (x86_64)',
          heroLabel: 'Download for Linux',
          ext: '.AppImage',
        },
      },
);

const sourceStatusText = computed(() => {
  if (source.value === 'mirror') return zh.value ? '直连高速镜像' : 'Direct CDN mirror';
  if (mirrorState.value === 'checking') return zh.value ? '正在检测直连镜像…' : 'Checking CDN mirror…';
  return zh.value ? 'GitHub Releases 直链' : 'GitHub Releases direct';
});

const macAssetName = computed(() => {
  const id: DesktopTargetId = detectedTarget.value === 'mac-x64' ? 'mac-x64' : 'mac-arm64';
  return orderedTargets.value.find((t) => t.target === id)?.asset.name || 'pi-*-mac-arm64.dmg';
});

const winAssetName = computed(
  () => orderedTargets.value.find((t) => t.target === 'win-x64')?.asset.name || 'pi-*-win-x64.exe',
);

const linuxAssetName = computed(
  () => orderedTargets.value.find((t) => t.target === 'linux-x64')?.asset.name || 'pi-*-linux-x86_64.AppImage',
);

const macVerifyCmd = computed(() => `shasum -a 256 ~/Downloads/${macAssetName.value}`);
const macCodesignCmd = 'codesign --verify --deep --strict --verbose=2 "/Applications/pi.app"';
const macQuarantineCmd =
  'codesign --verify --deep --strict --verbose=2 "/Applications/pi.app" &&\nxattr -dr com.apple.quarantine "/Applications/pi.app"';
const winVerifyCmd = computed(() => `Get-FileHash "$HOME\\Downloads\\${winAssetName.value}" -Algorithm SHA256`);
const linuxRunCmd = computed(
  () => `sha256sum ${linuxAssetName.value}\nchmod +x ${linuxAssetName.value}\n./${linuxAssetName.value}`,
);
const cliCommand = 'npx pi-webapp';

const installTabs = computed<Array<{ id: InstallTab; label: string }>>(() => [
  { id: 'macos', label: 'macOS' },
  { id: 'windows', label: 'Windows' },
  { id: 'linux', label: 'Linux' },
  { id: 'arch', label: 'Arch AUR' },
]);
</script>

<template>
  <div class="dl-page">
    <div class="dl-backdrop" aria-hidden="true">
      <div class="dl-zenith"></div>
      <div class="dl-dots"></div>
      <div class="dl-rails"></div>
    </div>

    <!-- Opening hero: immediate 1-click download above the fold -->
    <header class="dl-hero-band">
      <div class="dl-container dl-hero-inner">
        <img
          class="dl-app-icon"
          :src="withBase('/logo.svg')"
          width="68"
          height="68"
          alt="pi"
        />

        <h1 class="dl-title">{{ zh ? '下载 pi 桌面版' : 'Download pi for desktop' }}</h1>
        <p class="dl-lead">
          {{
            zh
              ? '独立桌面窗口，自带 Node.js 与 Pi 运行时，下载后即可启动你的本地 Agent 工作台。'
              : 'Standalone workbench window with Node.js and Pi bundled. Open your local Agent workspace right away.'
          }}
        </p>

        <div v-if="heroTarget" class="desktop-dl-hero dl-hero-cta">
          <a
            class="dl-primary-btn primary"
            :href="primaryDownloadUrl(heroTarget)"
            rel="noopener"
          >
            <!-- OS glyph -->
            <svg
              v-if="targetMeta[heroTarget.target]?.os === 'mac'"
              viewBox="0 0 24 24"
              width="18"
              height="18"
              fill="currentColor"
              aria-hidden="true"
            >
              <path d="M16.37 12.68c-.02-2.2 1.8-3.27 1.88-3.32-1.03-1.5-2.63-1.7-3.2-1.73-1.35-.14-2.66.8-3.35.8-.7 0-1.76-.78-2.9-.76-1.48.02-2.86.87-3.62 2.2-1.56 2.7-.4 6.69 1.1 8.88.74 1.07 1.62 2.27 2.77 2.23 1.12-.04 1.54-.72 2.89-.72 1.34 0 1.73.72 2.9.69 1.2-.02 1.96-1.09 2.69-2.16.85-1.24 1.2-2.45 1.22-2.51-.03-.01-2.35-.9-2.38-3.5ZM14.17 6.1c.61-.75 1.03-1.78.91-2.82-.88.04-1.97.59-2.6 1.33-.56.65-1.05 1.71-.92 2.72.99.08 2-.5 2.61-1.23Z" />
            </svg>
            <svg
              v-else-if="targetMeta[heroTarget.target]?.os === 'win'"
              viewBox="0 0 24 24"
              width="17"
              height="17"
              fill="currentColor"
              aria-hidden="true"
            >
              <path d="M3 5.55 10.6 4.5v7.05H3V5.55Zm0 12.9 7.6 1.05v-7H3v5.95Zm8.55 1.18L21 21v-8.45h-9.45v7.08Zm0-15.26v7.18H21V3l-9.45 1.37Z" />
            </svg>
            <svg
              v-else
              viewBox="0 0 24 24"
              width="18"
              height="18"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect x="3" y="4" width="18" height="16" rx="3" />
              <path d="m7 9 3 3-3 3" />
              <path d="M13 15h4" />
            </svg>
            <span>{{ targetMeta[heroTarget.target]?.heroLabel || (zh ? '立即下载桌面版' : 'Download desktop') }}</span>
            <svg
              class="dl-btn-arrow"
              viewBox="0 0 24 24"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              stroke-width="2.1"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M12 4v12" />
              <path d="m7 11 5 5 5-5" />
              <path d="M5 20h14" />
            </svg>
          </a>
        </div>

        <!-- Clean typographic metadata row (zero decorative pills) -->
        <p class="dl-meta-row">
          <span class="desktop-dl-version">pi v{{ manifest.version }} · desktop {{ manifest.build }}</span>
          <template v-if="heroTarget && formatMegabytes(heroTarget.asset.bytes)">
            <span class="dl-sep" aria-hidden="true">·</span>
            <span class="dl-num">{{ formatMegabytes(heroTarget.asset.bytes) }}</span>
          </template>
          <span class="dl-sep" aria-hidden="true">·</span>
          <span>{{ sourceStatusText }}</span>
          <span class="dl-sep" aria-hidden="true">·</span>
          <a href="#install">{{ zh ? '未签名测试版说明' : 'Unsigned test build notes' }}</a>
          <span class="dl-sep" aria-hidden="true">·</span>
          <a :href="checksumsUrl" target="_blank" rel="noopener">SHA256SUMS</a>
          <span class="dl-sep" aria-hidden="true">·</span>
          <a :href="githubReleaseUrl" target="_blank" rel="noopener">
            {{ zh ? 'Release 说明' : 'Release notes' }}
          </a>
        </p>

        <!-- Mirror fallback notice (only shown when R2 is unreachable) -->
        <div v-if="mirrorState === 'unavailable'" class="desktop-dl-notice" role="status">
          <span>
            {{
              zh
                ? '直连镜像暂不可用，当前已自动切换为 GitHub Releases 官方直链。'
                : 'Direct CDN mirror is temporarily unavailable. GitHub Releases direct links are active.'
            }}
          </span>
          <span class="dl-notice-actions">
            <button type="button" class="dl-inline-btn" @click="retryMirror">
              {{ zh ? '重试镜像' : 'Retry mirror' }}
            </button>
            <span class="dl-sep" aria-hidden="true">·</span>
            <a :href="GITHUB_RELEASES" target="_blank" rel="noopener">
              {{ zh ? '全部 Releases' : 'All releases' }}
            </a>
          </span>
        </div>
      </div>
    </header>

    <!-- All platforms matrix -->
    <section class="dl-section" :aria-label="zh ? '全部平台安装包' : 'All platform installers'">
      <div class="dl-container">
        <div class="dl-section-head">
          <h2>{{ zh ? '全部平台' : 'All platforms' }}</h2>
          <p class="dl-section-note">
            {{
              zh
                ? '默认经由 Cloudflare R2 直连加速，提供 GitHub 备用与 SHA256 校验（不含 ARM 版 Windows / Linux）。'
                : 'Served via Cloudflare R2 direct mirror with GitHub fallback and SHA256 verification (no Windows/Linux ARM).'
            }}
          </p>
        </div>

        <div class="dl-grid">
          <article
            v-for="item in orderedTargets"
            :key="item.target"
            class="desktop-dl-card"
            :class="{ recommended: detectedTarget === item.target }"
          >
            <div class="dl-card-top">
              <span class="dl-os-mark" aria-hidden="true">
                <svg
                  v-if="targetMeta[item.target]?.os === 'mac'"
                  viewBox="0 0 24 24"
                  width="22"
                  height="22"
                  fill="currentColor"
                >
                  <path d="M16.37 12.68c-.02-2.2 1.8-3.27 1.88-3.32-1.03-1.5-2.63-1.7-3.2-1.73-1.35-.14-2.66.8-3.35.8-.7 0-1.76-.78-2.9-.76-1.48.02-2.86.87-3.62 2.2-1.56 2.7-.4 6.69 1.1 8.88.74 1.07 1.62 2.27 2.77 2.23 1.12-.04 1.54-.72 2.89-.72 1.34 0 1.73.72 2.9.69 1.2-.02 1.96-1.09 2.69-2.16.85-1.24 1.2-2.45 1.22-2.51-.03-.01-2.35-.9-2.38-3.5ZM14.17 6.1c.61-.75 1.03-1.78.91-2.82-.88.04-1.97.59-2.6 1.33-.56.65-1.05 1.71-.92 2.72.99.08 2-.5 2.61-1.23Z" />
                </svg>
                <svg
                  v-else-if="targetMeta[item.target]?.os === 'win'"
                  viewBox="0 0 24 24"
                  width="20"
                  height="20"
                  fill="currentColor"
                >
                  <path d="M3 5.55 10.6 4.5v7.05H3V5.55Zm0 12.9 7.6 1.05v-7H3v5.95Zm8.55 1.18L21 21v-8.45h-9.45v7.08Zm0-15.26v7.18H21V3l-9.45 1.37Z" />
                </svg>
                <svg
                  v-else
                  viewBox="0 0 24 24"
                  width="21"
                  height="21"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.9"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <rect x="3" y="4" width="18" height="16" rx="3" />
                  <path d="m7 9 3 3-3 3" />
                  <path d="M13 15h4" />
                </svg>
              </span>

              <div class="dl-card-meta-right">
                <span v-if="detectedTarget === item.target" class="dl-detected-label">
                  {{ zh ? '当前设备' : 'This device' }}
                </span>
                <span v-if="formatMegabytes(item.asset.bytes)" class="dl-card-size dl-num">
                  {{ formatMegabytes(item.asset.bytes) }}
                </span>
              </div>
            </div>

            <div class="dl-card-body">
              <h3 class="dl-card-title">{{ targetMeta[item.target]?.name || item.target }}</h3>
              <p class="dl-card-arch">{{ targetMeta[item.target]?.arch || item.asset.name }}</p>
              <p class="dl-card-file" :title="item.asset.name">
                <code>{{ item.asset.name.replace(/^pi-[^-]+-desktop\.\d+-/, '') }}</code>
              </p>
            </div>

            <div class="dl-card-footer">
              <a
                class="dl-card-btn primary"
                :class="{ standout: detectedTarget === item.target }"
                :href="primaryDownloadUrl(item)"
                rel="noopener"
              >
                <svg
                  viewBox="0 0 24 24"
                  width="15"
                  height="15"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 3v12" />
                  <path d="m7 10 5 5 5-5" />
                  <path d="M5 20h14" />
                </svg>
                <span>{{ zh ? `下载 ${targetMeta[item.target]?.ext || ''}` : `Download ${targetMeta[item.target]?.ext || ''}` }}</span>
              </a>

              <div class="dl-card-utils">
                <a
                  v-if="source === 'mirror'"
                  :href="githubAssetUrl(manifest.tag, item.asset.name)"
                  target="_blank"
                  rel="noopener"
                >
                  {{ zh ? 'GitHub 备用' : 'GitHub mirror' }}
                </a>
                <button
                  v-if="item.asset.sha256"
                  type="button"
                  class="dl-sha-btn"
                  :title="item.asset.sha256"
                  @click="copyText(item.asset.sha256, `sha-${item.target}`)"
                >
                  {{
                    copiedKey === `sha-${item.target}`
                      ? (zh ? '已复制 SHA256' : 'SHA256 copied')
                      : `SHA256 ${item.asset.sha256.slice(0, 8)}`
                  }}
                </button>
                <a
                  v-else
                  class="dl-sha-btn"
                  :href="checksumsUrl"
                  target="_blank"
                  rel="noopener"
                >
                  SHA256SUMS
                </a>
              </div>
            </div>
          </article>
        </div>

        <!-- CLI alternative & quick section index -->
        <div class="dl-alt-bar">
          <div class="dl-alt-left">
            <span class="dl-alt-label">
              {{ zh ? '更偏好命令行启动？同一套工作台与数据目录：' : 'Prefer the command line? Same workbench and shared data:' }}
            </span>
            <div class="dl-cli-strip">
              <span class="dl-cli-prompt" aria-hidden="true">$</span>
              <code>{{ cliCommand }}</code>
              <button
                type="button"
                class="dl-cli-copy"
                :aria-label="zh ? '复制 npx 命令' : 'Copy npx command'"
                @click="copyText(cliCommand, 'cli')"
              >
                {{ copiedKey === 'cli' ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy') }}
              </button>
            </div>
            <a class="dl-alt-link" :href="href('/getting-started')">
              {{ zh ? '查看 Web 启动器指南 →' : 'Web launcher guide →' }}
            </a>
          </div>

          <nav class="dl-quick-nav" :aria-label="zh ? '页面导航' : 'On this page'">
            <a href="#install">{{ zh ? '安装与校验' : 'Install & verify' }}</a>
            <a href="#web-preview">{{ zh ? '内置网页预览' : 'Web Preview' }}</a>
            <a href="#cannot-connect">{{ zh ? '连接排错' : 'Connection' }}</a>
            <a href="#update-the-desktop-app">{{ zh ? '更新桌面版' : 'Updates' }}</a>
          </nav>
        </div>
      </div>
    </section>

    <!-- Interactive platform install & verification section -->
    <section id="install" class="dl-section dl-install-section">
      <div class="dl-container">
        <div class="dl-install-head">
          <div>
            <h2>{{ zh ? '安装与首次打开' : 'Install and verify' }}</h2>
            <p class="dl-section-note">
              {{
                zh
                  ? '当前桌面版为未公证的测试预发布版（macOS 含 ad-hoc 签名，Windows 与 Linux 未签名）。建议先核对同版本的 SHA256SUMS，再按下方步骤完成首次启动。'
                  : 'Desktop builds are published as unsigned test pre-releases (ad-hoc signed on macOS, unsigned on Windows and Linux). Verify against SHA256SUMS from the same release before launching.'
              }}
            </p>
          </div>

          <div class="dl-segmented" role="tablist" :aria-label="zh ? '选择操作系统安装步骤' : 'Select operating system'">
            <button
              v-for="tab in installTabs"
              :key="tab.id"
              type="button"
              role="tab"
              :aria-selected="activeTab === tab.id"
              :class="{ active: activeTab === tab.id }"
              @click="selectTab(tab.id)"
            >
              {{ tab.label }}
            </button>
          </div>
        </div>

        <div class="dl-install-body" role="tabpanel">
          <!-- macOS steps -->
          <ol v-if="activeTab === 'macos'" class="dl-steps">
            <li>
              <div class="dl-step-content">
                <strong>{{ zh ? '退出旧版并拖入应用程序' : 'Quit any older copy and drag to Applications' }}</strong>
                <p>
                  {{
                    zh
                      ? '若正在运行旧版桌面应用，请先退出并按提示停止后台服务（不要删除 ~/.pi）。打开下载的 DMG，将 pi.app 拖进「应用程序」。旧版 Pi Webapp.app 不会被新名字覆盖，请顺手更新 Dock 图标。'
                      : 'Quit any older desktop copy first and stop its background service if asked (keep ~/.pi). Open the DMG and drag pi.app into Applications. An older Pi Webapp.app is not overwritten, so update your Dock shortcut.'
                  }}
                </p>
              </div>
            </li>
            <li>
              <div class="dl-step-content">
                <strong>{{ zh ? '校验安装包 SHA256 与应用签名' : 'Verify checksum and bundle signature' }}</strong>
                <p>
                  {{
                    zh
                      ? '将下方命令输出的哈希值与同版本 SHA256SUMS 比对；如不一致或 codesign 校验失败，请停止安装。'
                      : 'Compare the hash against SHA256SUMS from the same release, then verify the bundle signature. Stop if either check fails.'
                  }}
                </p>
                <div class="dl-code-box">
                  <pre><code>{{ macVerifyCmd }}</code></pre>
                  <button type="button" class="dl-code-copy" @click="copyText(macVerifyCmd, 'mac-sha')">
                    {{ copiedKey === 'mac-sha' ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy') }}
                  </button>
                </div>
                <div class="dl-code-box">
                  <pre><code>{{ macCodesignCmd }}</code></pre>
                  <button type="button" class="dl-code-copy" @click="copyText(macCodesignCmd, 'mac-sign')">
                    {{ copiedKey === 'mac-sign' ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy') }}
                  </button>
                </div>
              </div>
            </li>
            <li>
              <div class="dl-step-content">
                <strong>{{ zh ? '首次打开与解除单个应用隔离标记' : 'First launch and Gatekeeper approval' }}</strong>
                <p>
                  {{
                    zh
                      ? '打开 pi.app。若 macOS Gatekeeper 拦截，可前往「系统设置 → 隐私与安全性」点击「仍要打开」。若隔离标记仍阻止启动，在确认上述校验通过后，可仅对 pi.app 移除隔离标记（切勿全局关闭 Gatekeeper 或 SIP）：'
                      : 'Launch pi.app. If Gatekeeper blocks it, open System Settings → Privacy & Security and click Open Anyway. If quarantine still blocks launch after verifying above, clear quarantine for this app only (never disable Gatekeeper or SIP globally):'
                  }}
                </p>
                <div class="dl-code-box">
                  <pre><code>{{ macQuarantineCmd }}</code></pre>
                  <button type="button" class="dl-code-copy" @click="copyText(macQuarantineCmd, 'mac-quar')">
                    {{ copiedKey === 'mac-quar' ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy') }}
                  </button>
                </div>
              </div>
            </li>
          </ol>

          <!-- Windows steps -->
          <ol v-else-if="activeTab === 'windows'" class="dl-steps">
            <li>
              <div class="dl-step-content">
                <strong>{{ zh ? '在 PowerShell 中核对 SHA256' : 'Verify SHA256 in PowerShell' }}</strong>
                <p>
                  {{
                    zh
                      ? '将输出结果与同版本 SHA256SUMS 中的对应行比对，确认文件完整无误后再继续。'
                      : 'Compare the output with the matching line in SHA256SUMS from the same release before running the installer.'
                  }}
                </p>
                <div class="dl-code-box">
                  <pre><code>{{ winVerifyCmd }}</code></pre>
                  <button type="button" class="dl-code-copy" @click="copyText(winVerifyCmd, 'win-sha')">
                    {{ copiedKey === 'win-sha' ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy') }}
                  </button>
                </div>
              </div>
            </li>
            <li>
              <div class="dl-step-content">
                <strong>{{ zh ? '运行 .exe 安装程序' : 'Run the .exe installer' }}</strong>
                <p>
                  {{
                    zh
                      ? '由于测试版安装程序尚未代码签名，Windows SmartScreen 可能会提示「未知发布者」。在校验和完全一致的前提下选择继续安装即可。'
                      : 'Because test builds are unsigned, Windows SmartScreen may warn about an unknown publisher. Continue only after confirming the checksum matches.'
                  }}
                </p>
              </div>
            </li>
          </ol>

          <!-- Linux steps -->
          <ol v-else-if="activeTab === 'linux'" class="dl-steps">
            <li>
              <div class="dl-step-content">
                <strong>{{ zh ? '校验、赋予执行权限并启动 AppImage' : 'Verify, mark executable, and run AppImage' }}</strong>
                <p>
                  {{
                    zh
                      ? '核对 SHA256SUMS 后赋予可执行权限即可直接启动；若系统缺少 FUSE 支持，可在末尾加上 --appimage-extract-and-run 参数。'
                      : 'Verify against SHA256SUMS, make the AppImage executable, and run it. If your system lacks FUSE support, append --appimage-extract-and-run.'
                  }}
                </p>
                <div class="dl-code-box">
                  <pre><code>{{ linuxRunCmd }}</code></pre>
                  <button type="button" class="dl-code-copy" @click="copyText(linuxRunCmd, 'linux-run')">
                    {{ copiedKey === 'linux-run' ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy') }}
                  </button>
                </div>
              </div>
            </li>
          </ol>

          <!-- Arch AUR steps -->
          <ol v-else class="dl-steps">
            <li>
              <div class="dl-step-content">
                <strong>{{ zh ? '使用仓库维护的 Arch AUR 配方' : 'Use the maintained Arch AUR recipe' }}</strong>
                <p>
                  {{
                    zh
                      ? 'Arch Linux 用户可以直接使用仓库中维护的 packaging/arch 配方，其中 README 详细说明了 makepkg 构建、自动更新以及从手动 AppImage 无痛迁移的步骤。'
                      : 'Arch Linux users can build from the packaging/arch recipe in the repository. Its README covers makepkg builds, automated updates, and migrating from a manual AppImage without duplicate entries.'
                  }}
                </p>
                <p class="dl-arch-link-row">
                  <a
                    href="https://github.com/chengzhiyi/pi-webapp/tree/alpha/packaging/arch"
                    target="_blank"
                    rel="noopener"
                  >
                    {{ zh ? '查看 packaging/arch 目录与 README →' : 'Open packaging/arch on GitHub →' }}
                  </a>
                </p>
              </div>
            </li>
          </ol>

          <p class="dl-install-foot">
            {{
              zh
                ? '首次启动后可在 macOS 菜单栏选择「pi → 关于 pi」确认外壳与业务包版本，然后前往 '
                : 'After first launch, open pi → 关于 pi (About pi) to confirm the shell and running versions, then continue with '
            }}
            <a :href="href(zh ? '/getting-started#connect-a-model' : '/getting-started#_3-connect-a-model')">
              {{ zh ? '快速开始 → 连接模型' : 'Quick start → Connect a model' }}
            </a>
            {{ zh ? '。不要使用他人转发的安装包或源码压缩包。' : '. Never use forwarded installers or source ZIPs.' }}
          </p>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.dl-page {
  --dl-text-heading: 1.375rem;
  --dl-text-body: 0.9375rem;
  --dl-text-sm: 0.8125rem;
  position: relative;
  overflow-x: clip;
}

.dl-num {
  font-variant-numeric: tabular-nums;
}

/* Full-bleed architectural backdrop matching the home page */
.dl-backdrop {
  position: absolute;
  inset: 0 0 auto 0;
  height: 760px;
  overflow: hidden;
  z-index: 0;
  pointer-events: none;
  mask-image: linear-gradient(to bottom, #000 55%, transparent);
  -webkit-mask-image: linear-gradient(to bottom, #000 55%, transparent);
}

.dl-zenith {
  position: absolute;
  inset: -120px 0 auto 0;
  height: 540px;
  background:
    radial-gradient(58% 58% at 50% 18%, rgba(52, 81, 209, 0.11), transparent 72%),
    radial-gradient(36% 42% at 50% 0%, rgba(15, 23, 42, 0.04), transparent 70%);
}

.dark .dl-zenith {
  background:
    radial-gradient(58% 56% at 50% 16%, rgba(110, 142, 255, 0.19), transparent 72%),
    radial-gradient(34% 40% at 50% 0%, rgba(148, 163, 184, 0.08), transparent 70%);
}

.dl-dots {
  position: absolute;
  inset: 0;
  background-image: radial-gradient(circle, var(--hx-grid) 1px, transparent 1px);
  background-size: 24px 24px;
  mask-image: radial-gradient(ellipse 68% 60% at 50% 24%, #000 18%, transparent 78%);
  -webkit-mask-image: radial-gradient(ellipse 68% 60% at 50% 24%, #000 18%, transparent 78%);
}

.dl-rails {
  position: absolute;
  left: 50%;
  top: 0;
  width: min(1152px, 100%);
  height: 100%;
  transform: translateX(-50%);
  border-left: 1px solid color-mix(in srgb, var(--hx-card-edge) 55%, transparent);
  border-right: 1px solid color-mix(in srgb, var(--hx-card-edge) 55%, transparent);
  mask-image: linear-gradient(to bottom, #000 16%, transparent 74%);
  -webkit-mask-image: linear-gradient(to bottom, #000 16%, transparent 74%);
}

.dl-container {
  position: relative;
  z-index: 1;
  max-width: 1152px;
  margin: 0 auto;
  padding: 0 24px;
}

/* ---------- Hero ---------- */
.dl-hero-band {
  position: relative;
  z-index: 1;
  padding: 52px 0 40px;
}

.dl-hero-inner {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
}

.dl-app-icon {
  display: block;
  width: 68px;
  height: 68px;
  margin-bottom: 20px;
  border-radius: 16px;
  filter: drop-shadow(0 16px 32px rgba(52, 81, 209, 0.22));
}

.dark .dl-app-icon {
  filter: drop-shadow(0 18px 36px rgba(110, 142, 255, 0.28));
}

.dl-title {
  margin: 0;
  font-size: clamp(2.15rem, 4.4vw, 3.2rem);
  font-weight: 650;
  line-height: 1.12;
  letter-spacing: -0.03em;
  color: var(--hx-ink);
  text-wrap: balance;
}

:lang(zh) .dl-title {
  letter-spacing: -0.015em;
  line-height: 1.18;
}

.dl-lead {
  margin: 14px auto 0;
  max-width: 580px;
  font-size: var(--dl-text-body);
  line-height: 1.65;
  color: var(--vp-c-text-2);
  text-wrap: pretty;
}

.dl-hero-cta {
  margin-top: 28px;
}

.dl-primary-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 50px;
  padding: 0 26px;
  border-radius: 12px;
  font-size: var(--dl-text-body);
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--hx-btn-fg);
  background: var(--hx-btn-bg);
  border: 1px solid transparent;
  text-decoration: none;
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.14),
    0 14px 32px -14px rgba(15, 23, 42, 0.6);
  transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1),
    background-color 180ms cubic-bezier(0.22, 1, 0.36, 1),
    box-shadow 180ms cubic-bezier(0.22, 1, 0.36, 1);
}

.dark .dl-primary-btn {
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.65),
    0 16px 38px -14px rgba(110, 142, 255, 0.45);
}

.dl-primary-btn:hover {
  background: var(--hx-btn-bg-hover);
  transform: translateY(-2px);
}

.dl-btn-arrow {
  opacity: 0.72;
  transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease;
}

.dl-primary-btn:hover .dl-btn-arrow {
  opacity: 1;
  transform: translateY(1px);
}

.dl-meta-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: center;
  gap: 6px 8px;
  margin: 16px 0 0;
  font-size: var(--dl-text-sm);
  line-height: 1.6;
  color: var(--vp-c-text-2);
}

.desktop-dl-version {
  font-weight: 600;
  color: var(--hx-ink);
  font-variant-numeric: tabular-nums;
}

.dl-sep {
  color: var(--vp-c-text-3);
  user-select: none;
}

.dl-meta-row a {
  color: var(--vp-c-text-2);
  text-decoration: none;
  transition: color 160ms ease;
}

.dl-meta-row a:hover {
  color: var(--hx-accent);
  text-decoration: underline;
  text-underline-offset: 3px;
}

.desktop-dl-notice {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 8px 12px;
  margin-top: 18px;
  padding: 10px 16px;
  border-radius: 10px;
  border: 1px solid var(--hx-card-edge);
  background: var(--hx-card);
  font-size: var(--dl-text-sm);
  color: var(--vp-c-text-2);
}

.dl-notice-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.dl-inline-btn {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--hx-accent);
  font-size: var(--dl-text-sm);
  font-weight: 600;
  cursor: pointer;
}

.dl-inline-btn:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}

.desktop-dl-notice a {
  color: var(--hx-accent);
  font-weight: 500;
  text-decoration: none;
}

.desktop-dl-notice a:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}

/* ---------- Platform Grid ---------- */
.dl-section {
  position: relative;
  z-index: 1;
  padding: 20px 0 40px;
}

.dl-section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px 24px;
  margin-bottom: 20px;
}

.dl-section-head h2,
.dl-install-head h2 {
  margin: 0;
  padding: 0;
  border: 0;
  font-size: var(--dl-text-heading);
  font-weight: 650;
  letter-spacing: -0.02em;
  color: var(--hx-ink);
}

.dl-section-note {
  margin: 0;
  max-width: 62ch;
  font-size: var(--dl-text-sm);
  line-height: 1.6;
  color: var(--vp-c-text-2);
}

.dl-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
}

@media (max-width: 1024px) {
  .dl-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 580px) {
  .dl-grid {
    grid-template-columns: 1fr;
  }
}

.desktop-dl-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 20px;
  border-radius: 14px;
  border: 1px solid var(--hx-card-edge);
  background: var(--hx-card);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1),
    border-color 200ms cubic-bezier(0.22, 1, 0.36, 1),
    box-shadow 200ms cubic-bezier(0.22, 1, 0.36, 1);
}

.desktop-dl-card:hover {
  transform: translateY(-2px);
  border-color: var(--hx-card-edge-hover);
  box-shadow: 0 18px 40px -24px rgba(15, 23, 42, 0.28);
}

.dark .desktop-dl-card:hover {
  box-shadow: 0 22px 48px -24px rgba(0, 0, 0, 0.78);
}

.desktop-dl-card.recommended {
  border-color: color-mix(in srgb, var(--hx-accent) 52%, var(--hx-card-edge));
  box-shadow:
    inset 0 2px 0 0 var(--hx-accent),
    0 16px 36px -24px rgba(52, 81, 209, 0.32);
}

.dark .desktop-dl-card.recommended {
  box-shadow:
    inset 0 2px 0 0 var(--hx-accent),
    0 20px 44px -24px rgba(110, 142, 255, 0.26);
}

.dl-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.dl-os-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: 10px;
  color: var(--hx-ink);
  background: color-mix(in srgb, var(--hx-ink) 5%, transparent);
}

.dark .dl-os-mark {
  background: rgba(255, 255, 255, 0.06);
}

.dl-card-meta-right {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  font-size: var(--dl-text-sm);
}

.dl-detected-label {
  font-weight: 600;
  color: var(--hx-accent);
}

.dl-card-size {
  color: var(--vp-c-text-2);
}

.dl-card-body {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dl-card-title {
  margin: 0;
  font-size: var(--dl-text-body);
  font-weight: 650;
  color: var(--hx-ink);
}

.dl-card-arch {
  margin: 0;
  font-size: var(--dl-text-sm);
  line-height: 1.5;
  color: var(--vp-c-text-2);
}

.dl-card-file {
  margin: 4px 0 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dl-card-file code {
  font-size: var(--dl-text-sm);
  color: var(--vp-c-text-3);
  background: transparent;
  padding: 0;
}

.dl-card-footer {
  margin-top: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 6px;
}

.dl-card-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  height: 38px;
  padding: 0 14px;
  border-radius: 9px;
  font-size: var(--dl-text-sm);
  font-weight: 600;
  text-decoration: none;
  color: var(--hx-ink);
  background: color-mix(in srgb, var(--hx-ink) 6%, transparent);
  border: 1px solid var(--hx-card-edge);
  transition: background-color 160ms ease, border-color 160ms ease, color 160ms ease;
}

.dark .dl-card-btn {
  background: rgba(255, 255, 255, 0.06);
}

.dl-card-btn:hover {
  border-color: var(--hx-accent);
  color: var(--hx-accent);
}

.dl-card-btn.standout {
  color: var(--hx-btn-fg);
  background: var(--hx-btn-bg);
  border-color: transparent;
}

.dl-card-btn.standout:hover {
  color: var(--hx-btn-fg);
  background: var(--hx-btn-bg-hover);
  border-color: transparent;
}

.dl-card-utils {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: var(--dl-text-sm);
}

.dl-card-utils a,
.dl-sha-btn {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: var(--dl-text-sm);
  text-decoration: none;
  cursor: pointer;
  transition: color 160ms ease;
}

.dl-sha-btn {
  font-family: var(--vp-font-family-mono);
  margin-left: auto;
}

.dl-card-utils a:hover,
.dl-sha-btn:hover {
  color: var(--hx-accent);
}

/* ---------- Alternative CLI strip & quick nav ---------- */
.dl-alt-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 16px 24px;
  margin-top: 24px;
  padding-top: 20px;
  border-top: 1px solid var(--hx-card-edge);
  font-size: var(--dl-text-sm);
}

.dl-alt-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 12px;
}

.dl-alt-label {
  color: var(--vp-c-text-2);
}

.dl-cli-strip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 2px 4px 2px 11px;
  border-radius: 8px;
  border: 1px solid var(--hx-card-edge);
  background: var(--hx-pill-bg);
}

.dl-cli-prompt {
  font-family: var(--vp-font-family-mono);
  color: var(--vp-c-text-3);
  user-select: none;
}

.dl-cli-strip code {
  font-family: var(--vp-font-family-mono);
  font-size: var(--dl-text-sm);
  color: var(--hx-ink);
  background: none;
  padding: 0;
}

.dl-cli-copy {
  height: 26px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid var(--hx-card-edge);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-size: var(--dl-text-sm);
  font-weight: 500;
  cursor: pointer;
  transition: color 160ms ease, border-color 160ms ease;
}

.dl-cli-copy:hover {
  color: var(--hx-ink);
  border-color: var(--hx-card-edge-hover);
}

.dl-alt-link {
  color: var(--hx-accent);
  font-weight: 500;
  text-decoration: none;
}

.dl-alt-link:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}

.dl-quick-nav {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 16px;
}

.dl-quick-nav a {
  color: var(--vp-c-text-2);
  text-decoration: none;
  font-weight: 500;
  transition: color 160ms ease;
}

.dl-quick-nav a:hover {
  color: var(--hx-ink);
}

/* ---------- Install & Verify Section ---------- */
.dl-install-section {
  padding-top: 32px;
  padding-bottom: 52px;
  scroll-margin-top: calc(var(--vp-nav-height) + 20px);
}

.dl-install-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px 24px;
  margin-bottom: 24px;
}

.dl-install-head .dl-section-note {
  margin-top: 8px;
}

/* Connected segmented control for OS selection */
.dl-segmented {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 4px;
  border-radius: 10px;
  border: 1px solid var(--hx-card-edge);
  background: var(--hx-pill-bg);
  max-width: 100%;
  overflow-x: auto;
}

.dl-segmented button {
  padding: 6px 14px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  font-size: var(--dl-text-sm);
  font-weight: 500;
  color: var(--vp-c-text-2);
  white-space: nowrap;
  cursor: pointer;
  transition: color 160ms ease, background-color 180ms ease;
}

.dl-segmented button:hover {
  color: var(--hx-ink);
}

.dl-segmented button.active {
  color: var(--hx-pill-on-fg);
  background: var(--hx-pill-on-bg);
}

.dl-install-body {
  padding: 28px 30px;
  border-radius: 16px;
  border: 1px solid var(--hx-card-edge);
  background: var(--hx-card);
}

.dl-steps {
  list-style: none;
  counter-reset: dl-step;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 22px;
}

.dl-steps li {
  counter-increment: dl-step;
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}

.dl-steps li::before {
  content: counter(dl-step);
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  font-size: var(--dl-text-sm);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--hx-accent);
  background: var(--vp-c-brand-soft);
}

.dl-step-content strong {
  display: block;
  font-size: var(--dl-text-body);
  font-weight: 600;
  color: var(--hx-ink);
  line-height: 1.45;
}

.dl-step-content p {
  margin: 6px 0 0;
  max-width: 65ch;
  font-size: var(--dl-text-body);
  line-height: 1.65;
  color: var(--vp-c-text-2);
}

.dl-code-box {
  position: relative;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-top: 10px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--hx-card-edge);
  background: var(--vp-code-block-bg, var(--vp-c-bg-alt));
}

.dl-code-box pre {
  margin: 0;
  overflow-x: auto;
  flex: 1;
  min-width: 0;
}

.dl-code-box code {
  font-family: var(--vp-font-family-mono);
  font-size: var(--dl-text-sm);
  line-height: 1.65;
  color: var(--vp-c-text-1);
  white-space: pre;
}

.dl-code-copy {
  flex-shrink: 0;
  height: 28px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--hx-card-edge);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-size: var(--dl-text-sm);
  font-weight: 500;
  cursor: pointer;
  transition: color 160ms ease, border-color 160ms ease;
}

.dl-code-copy:hover {
  color: var(--hx-ink);
  border-color: var(--hx-card-edge-hover);
}

.dl-arch-link-row a {
  color: var(--hx-accent);
  font-weight: 500;
  text-decoration: none;
}

.dl-arch-link-row a:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}

.dl-install-foot {
  margin: 24px 0 0;
  padding-top: 18px;
  border-top: 1px solid var(--hx-card-edge);
  font-size: var(--dl-text-sm);
  line-height: 1.65;
  color: var(--vp-c-text-2);
}

.dl-install-foot a {
  color: var(--hx-accent);
  font-weight: 500;
  text-decoration: none;
}

.dl-install-foot a:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}

@media (max-width: 640px) {
  .dl-hero-band {
    padding: 36px 0 28px;
  }

  .dl-primary-btn {
    width: 100%;
    max-width: 340px;
  }

  .dl-install-body {
    padding: 20px 18px;
  }

  .dl-steps li {
    grid-template-columns: 1fr;
    gap: 8px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dl-primary-btn,
  .dl-btn-arrow,
  .desktop-dl-card,
  .dl-card-btn {
    transition: none;
  }
}
</style>
