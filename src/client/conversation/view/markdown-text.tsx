import { lazy, Suspense, useMemo } from "react";
import type { MarkdownLabels, MarkdownPathImages } from "#ui/shared/primitives/markdown/MarkdownText.tsx";
import { localize as t, useLocale } from "#ui/locale/preference.ts";

// KaTeX, Shiki and the shared renderer load after startup instead of in the boot chunk.
// PiApp warms them up once a session has activity or sends a prompt, and LazyMarkdownText
// loads them on demand via Suspense for any other markdown surface.
export const loadMarkdownText = () => import("#ui/shared/primitives/markdown/MarkdownText.tsx");
const MarkdownText = lazy(() => loadMarkdownText().then((module) => ({ default: module.MarkdownText })));

/** Localized code and footnote chrome. Identity changes only with the locale, because a new
 * labels object discards MarkdownText's streaming cache mid-message. */
export function useMarkdownLabels(): MarkdownLabels {
  const locale = useLocale();
  return useMemo(() => ({
    code: {
      copyLabel: t("复制", "Copy"),
      copiedLabel: t("已复制", "Copied"),
      toolbarLabels: {
        codeLabel: t("代码块", "Code block"),
        wrapLabel: t("自动换行", "Wrap"),
        unwrapLabel: t("取消换行", "Unwrap"),
        preview: {
          previewLabel: t("预览", "Preview"),
          sourceLabel: t("源码", "Code"),
          expandLabel: t("放大预览", "Expand preview"),
          downloadLabel: t("下载 SVG", "Download SVG"),
          reloadLabel: t("重新加载", "Reload"),
          renderingLabel: t("正在渲染…", "Rendering…"),
          renderErrorLabel: t("渲染失败，已切换至源码", "Preview failed; showing source"),
          dialogLabel: t("代码块预览", "Code preview"),
          closeLabel: t("关闭预览", "Close preview"),
        },
      },
    },
    footnotes: t("脚注", "Footnotes"),
  }), [locale]);
}

export function LazyMarkdownText({ text, streaming, labels, pathImages }: { text: string; streaming?: boolean; labels: MarkdownLabels; pathImages?: MarkdownPathImages }) {
  return <Suspense fallback={<div className="pi-markdown-pending">{text}</div>}>
    <MarkdownText text={text} streaming={streaming} labels={labels} pathImages={pathImages} />
  </Suspense>;
}
