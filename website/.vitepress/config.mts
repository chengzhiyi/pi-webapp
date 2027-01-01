import { defineConfig, type HeadConfig } from 'vitepress';

const repo = 'https://github.com/chengzhiyi/pi-webapp';
const npmUrl = 'https://www.npmjs.com/package/pi-webapp';
const piDevUrl = 'https://pi.dev/packages/pi-webapp';
// The site is served from the root of its own domain. For the project URL
// (https://chengzhiyi.github.io/pi-webapp/) build with DOCS_BASE=/pi-webapp/.
const base = process.env.DOCS_BASE ?? '/';
const siteUrl = 'https://pi.emath.top';
const ogImageUrl = `${siteUrl}/og-cover.jpg`;
const enDefaultDescription = 'User guide for pi-webapp: an open-source, local-first personal customizable Agent workbench with interactive plugins.';
const zhDefaultDescription = 'pi-webapp 使用指南：开源、本地优先的个人可定制 Agent 工作台——你负责创意，Agent 负责落地。';
const enKeywords = 'pi-webapp,Pi Coding Agent,open-source AI agent workbench,local-first agent UI,interactive plugins,Three.js 3D Stage,OpenPencil,Excalidraw,AI developer workbench';
const zhKeywords = 'pi-webapp,Pi Coding Agent,开源AI工作台,本地优先Agent,个人AI工作台,交互式插件,3D Stage,OpenPencil,Excalidraw,AI编程工具';

function toCleanPath(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/');
  if (normalized === 'index.md') return '/';
  if (normalized.endsWith('/index.md')) return `/${normalized.slice(0, -'index.md'.length)}`;
  return `/${normalized.replace(/\.md$/, '')}`;
}

function buildSeoHead(pageData: { relativePath: string; filePath: string; title: string; description: string; frontmatter: Record<string, unknown> }): HeadConfig[] {
  const rel = pageData.relativePath.replace(/\\/g, '/');
  const head: HeadConfig[] = [];

  if (rel === 'index.md' || pageData.filePath === 'en/index.md') {
    head.push(['link', { rel: 'preload', as: 'image', type: 'image/webp', href: `${base}images/stage-3d.webp`, fetchpriority: 'high' }]);
  } else if (rel === 'zh/index.md') {
    head.push(['link', { rel: 'preload', as: 'image', type: 'image/webp', href: `${base}images/zh/stage-3d.webp`, fetchpriority: 'high' }]);
  }

  if (rel === '404.md' || rel.endsWith('/404.md')) {
    head.push(['meta', { name: 'robots', content: 'noindex,follow' }]);
    return head;
  }

  const isZh = rel === 'zh' || rel.startsWith('zh/');
  const isHome = rel === 'index.md' || rel === 'zh/index.md';
  const enRel = isZh ? rel.slice(3) : rel;
  const zhRel = isZh ? rel : `zh/${rel}`;

  const canonicalUrl = `${siteUrl}${toCleanPath(rel)}`;
  const enUrl = `${siteUrl}${toCleanPath(enRel)}`;
  const zhUrl = `${siteUrl}${toCleanPath(zhRel)}`;

  const rawTitle = (pageData.title || '').trim();
  const fullTitle = rawTitle
    ? (rawTitle.toLowerCase().includes('pi-webapp') ? rawTitle : `${rawTitle} | pi-webapp`)
    : 'pi-webapp';
  const description = (pageData.description || '').trim() || (isZh ? zhDefaultDescription : enDefaultDescription);
  const ogImageAlt = isZh
    ? 'pi-webapp — 开源、本地优先的个人可定制 Agent 工作台与六大官方交互式插件'
    : 'pi-webapp — Open-source, local-first personal customizable Agent workbench with six official interactive plugins';

  head.push(
    ['meta', { name: 'robots', content: 'index,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1' }],
    ['meta', { name: 'applicable-device', content: 'pc,mobile' }],
    ['meta', { name: 'keywords', content: isZh ? zhKeywords : enKeywords }],
    ['link', { rel: 'canonical', href: canonicalUrl }],
    ['link', { rel: 'alternate', hreflang: 'en', href: enUrl }],
    ['link', { rel: 'alternate', hreflang: 'zh-CN', href: zhUrl }],
    ['link', { rel: 'alternate', hreflang: 'x-default', href: enUrl }],
    ['meta', { property: 'og:type', content: isHome ? 'website' : 'article' }],
    ['meta', { property: 'og:site_name', content: 'pi-webapp' }],
    ['meta', { property: 'og:locale', content: isZh ? 'zh_CN' : 'en_US' }],
    ['meta', { property: 'og:locale:alternate', content: isZh ? 'en_US' : 'zh_CN' }],
    ['meta', { property: 'og:title', content: fullTitle }],
    ['meta', { property: 'og:description', content: description }],
    ['meta', { property: 'og:url', content: canonicalUrl }],
    ['meta', { property: 'og:image', content: ogImageUrl }],
    ['meta', { property: 'og:image:alt', content: ogImageAlt }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:title', content: fullTitle }],
    ['meta', { name: 'twitter:description', content: description }],
    ['meta', { name: 'twitter:image', content: ogImageUrl }],
  );

  if (isHome) {
    const jsonLd = {
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'WebSite',
          name: 'pi-webapp',
          alternateName: ['Pi Webapp', 'pi-webapp Workbench'],
          url: canonicalUrl,
          inLanguage: isZh ? 'zh-CN' : 'en',
          description,
        },
        {
          '@type': 'SoftwareApplication',
          name: 'pi-webapp',
          applicationCategory: 'DeveloperApplication',
          operatingSystem: 'macOS, Windows, Linux, Web',
          url: canonicalUrl,
          downloadUrl: isZh ? `${siteUrl}/zh/desktop` : `${siteUrl}/desktop`,
          softwareHelp: isZh ? `${siteUrl}/zh/introduction` : `${siteUrl}/introduction`,
          image: ogImageUrl,
          license: 'https://opensource.org/licenses/MIT',
          isAccessibleForFree: true,
          offers: {
            '@type': 'Offer',
            price: '0',
            priceCurrency: 'USD',
          },
          sameAs: [repo, npmUrl, piDevUrl],
          description,
        },
      ],
    };
    head.push(['script', { type: 'application/ld+json' }, JSON.stringify(jsonLd)]);
  }

  return head;
}

// The English guide lives in website/en/ and is published at the site root; the
// Chinese translation lives in website/zh/ and is published under /zh/.
type Labels = Record<string, string>;
const sidebar = (prefix: string, t: Labels) => [
  {
    text: t.gettingStarted,
    items: [
      { text: t.introduction, link: `${prefix}/introduction` },
      { text: t.desktop, link: `${prefix}/desktop` },
      { text: t.quickStart, link: `${prefix}/getting-started` },
      { text: t.usePi, link: `${prefix}/use-from-pi` },
    ],
  },
  {
    text: t.using,
    items: [
      { text: t.conversation, link: `${prefix}/conversation` },
      { text: t.sessions, link: `${prefix}/sessions` },
      { text: t.tools, link: `${prefix}/workspace-tools` },
      { text: t.diagrams, link: `${prefix}/diagrams` },
      { text: t.design, link: `${prefix}/design` },
      { text: t.video, link: `${prefix}/video` },
      { text: t.sheets, link: `${prefix}/sheets` },
      { text: t.docs, link: `${prefix}/docs` },
      { text: t.stage3d, link: `${prefix}/3d` },
    ],
  },
  {
    text: t.configuration,
    items: [
      { text: t.overview, link: `${prefix}/configuration` },
      { text: t.models, link: `${prefix}/models` },
      { text: t.extensions, link: `${prefix}/extensions` },
      { text: t.updates, link: `${prefix}/updates` },
    ],
  },
  { text: t.security, link: `${prefix}/security` },
  {
    text: t.help,
    items: [
      { text: t.troubleshooting, link: `${prefix}/troubleshooting` },
      { text: t.faq, link: `${prefix}/faq` },
    ],
  },
  {
    text: t.reference,
    items: [
      { text: t.cli, link: `${prefix}/reference/cli` },
      { text: t.env, link: `${prefix}/reference/environment` },
      { text: t.files, link: `${prefix}/reference/files` },
      { text: t.limits, link: `${prefix}/reference/limits` },
      { text: t.glossary, link: `${prefix}/reference/glossary` },
    ],
  },
  { text: t.changelog, link: `${prefix}/changelog` },
  { text: t.developers, link: `${prefix}/developers` },
];

const en: Labels = {
  gettingStarted: 'Getting started', introduction: 'Introduction', quickStart: 'Quick start', desktop: 'Desktop app',
  usePi: 'Use it from the Pi terminal', using: 'Using pi-webapp', conversation: 'Conversations',
  sessions: 'Sessions and workspaces', tools: 'Files, terminal and Git', diagrams: 'Diagrams with Excalidraw', design: 'UI design with OpenPencil', video: 'Video with OpenFilm', sheets: 'Spreadsheets with Sheets', docs: 'Collaborative Markdown with Docs', stage3d: '3D Stage with Three.js',
  configuration: 'Configuration', overview: 'Overview', models: 'Models and providers',
  extensions: 'Packages, skills and plugins', updates: 'Updates', security: 'Security and privacy', help: 'Help',
  troubleshooting: 'Troubleshooting', faq: 'FAQ', reference: 'Reference', cli: 'Command line',
  env: 'Environment variables', files: 'Files and directories', limits: 'Limits', glossary: 'Glossary',
  developers: 'Developers', changelog: 'Changelog',
};
const zh: Labels = {
  gettingStarted: '开始使用', introduction: '简介', quickStart: '快速开始', desktop: '桌面版',
  usePi: '在 Pi 终端里使用', using: '日常使用', conversation: '对话',
  sessions: '会话与工作区', tools: '文件、终端与 Git', diagrams: '用 Excalidraw 画图', design: '用 OpenPencil 做 UI 设计', video: '用 Video 做视频', sheets: '用 Sheets 做电子表格', docs: '用 Docs 写协作文档', stage3d: '用 3D Stage 做 3D 舞台',
  configuration: '配置', overview: '概览', models: '模型与提供方',
  extensions: '包、技能与插件', updates: '更新', security: '安全与隐私', help: '帮助',
  troubleshooting: '排错', faq: '常见问题', reference: '参考',  cli: '命令行',
  env: '环境变量', files: '文件与目录', limits: '限制', glossary: '术语表',
  developers: '开发者', changelog: '更新日志',
};

export default defineConfig({
  title: 'pi-webapp',
  lang: 'en',
  base,
  cleanUrls: true,
  // Dark unless the visitor has picked light with the switch in the navigation bar.
  appearance: 'dark',
  lastUpdated: true,
  sitemap: { hostname: siteUrl },
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}logo.svg` }],
    ['meta', { name: 'baidu-site-verification', content: 'codeva-RSETQ6JWf5' }],
  ],
  transformHead({ pageData }) {
    return buildSeoHead(pageData);
  },

  // Publish website/en/ at the site root. website/zh/ is already at /zh/.
  // Internal engineering material lives under docs/ and stays on GitHub; the
  // Developers page links to it.
  rewrites: { 'en/:rest*': ':rest*' },
  srcExclude: ['MAINTAINING.md', 'tests/**', 'test-results/**', 'node_modules/**'],

  markdown: { image: { lazyLoading: true } },

  locales: {
    root: {
      label: 'English',
      lang: 'en',
      description: 'User guide for pi-webapp: an open-source, local-first personal customizable Agent workbench with interactive plugins.',
      themeConfig: {
        nav: [
          { text: 'Download', link: '/desktop', activeMatch: '^/desktop' },
          { text: 'Guide', link: '/introduction', activeMatch: '^/(?!desktop|reference/|troubleshooting|faq|developers|changelog)' },
          { text: 'Reference', link: '/reference/cli', activeMatch: '^/reference/' },
          { text: 'Troubleshooting', link: '/troubleshooting', activeMatch: '^/(troubleshooting|faq)' },
          { text: 'Changelog', link: '/changelog' },
          { text: 'Developers', link: '/developers' },
        ],
        sidebar: sidebar('', en),
        editLink: { pattern: ({ filePath }) => `https://github.com/chengzhiyi/pi-webapp/edit/main/website/${filePath}`, text: 'Edit this page on GitHub' },
        footer: {
          message: 'These pages describe the source in this repository. Check <strong>Pi Settings → General</strong> for the version you are running.',
          copyright: 'MIT licensed · pi-webapp',
        },
      },
    },
    zh: {
      label: '简体中文',
      lang: 'zh-CN',
      link: '/zh/',
      description: 'pi-webapp 使用指南：开源、本地优先的个人可定制 Agent 工作台——你负责创意，Agent 负责落地。',
      themeConfig: {
        nav: [
          { text: '下载', link: '/zh/desktop', activeMatch: '^/zh/desktop' },
          { text: '指南', link: '/zh/introduction', activeMatch: '^/zh/(?!desktop|reference/|troubleshooting|faq|developers|changelog)' },
          { text: '参考', link: '/zh/reference/cli', activeMatch: '^/zh/reference/' },
          { text: '排错', link: '/zh/troubleshooting', activeMatch: '^/zh/(troubleshooting|faq)' },
          { text: '更新日志', link: '/zh/changelog' },
          { text: '开发者', link: '/zh/developers' },
        ],
        sidebar: sidebar('/zh', zh),
        editLink: { pattern: ({ filePath }) => `https://github.com/chengzhiyi/pi-webapp/edit/main/website/${filePath}`, text: '在 GitHub 上编辑此页' },
        outline: { level: [2, 3], label: '本页内容' },
        docFooter: { prev: '上一页', next: '下一页' },
        lastUpdated: { text: '最后更新于' },
        sidebarMenuLabel: '目录',
        returnToTopLabel: '回到顶部',
        langMenuLabel: '切换语言',
        darkModeSwitchLabel: '外观',
        lightModeSwitchTitle: '切换到浅色模式',
        darkModeSwitchTitle: '切换到深色模式',
        footer: {
          message: '这些页面描述本仓库的源码。请在 <strong>Pi 设置 → 通用设置</strong> 中查看你正在运行的版本。',
          copyright: 'MIT 许可 · pi-webapp',
        },
      },
    },
  },

  themeConfig: {
    logo: '/logo.svg',
    search: {
      provider: 'local',
      options: {
        // Index Latin words plus single Han characters, so Chinese queries work without word breaks.
        miniSearch: {
          options: {
            tokenize: (text: string) => text.toLowerCase().match(/[a-z0-9_]+|\p{Script=Han}|[^\s\p{P}\p{S}a-z0-9_\p{Script=Han}]+/gu) || [],
          },
        },
        locales: {
          zh: {
            translations: {
              button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
              modal: {
                noResultsText: '没有找到结果',
                resetButtonTitle: '清除搜索',
                footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' },
              },
            },
          },
        },
      },
    },
    outline: { level: [2, 3] },
    socialLinks: [{ icon: 'github', link: repo }],
  },
});
