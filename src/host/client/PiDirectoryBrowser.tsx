import type { ComponentProps } from "react";
import { DirectoryBrowser } from "../../../web/src/ui/workspace/DirectoryBrowser.tsx";
import { localize as t } from "../../../web/src/ui/locale/preference.ts";

function translate(key: string, params?: Record<string, string>) {
  const copy: Record<string, string> = {
    "browser.title": t("选择工作区目录", "Select workspace directory"), "browser.home": t("主目录", "Home"), "browser.newFolder": t("新建文件夹", "New folder"),
    "browser.folderName": t("文件夹名称", "Folder name"), "browser.createIn": t('在"{name}"中新建文件夹', 'Create folder in "{name}"'),
    "browser.untitledFolder": t("未命名文件夹", "Untitled folder"), "browser.create": t("创建", "Create"), "browser.cancel": t("取消", "Cancel"),
    "browser.open": t("打开", "Open"), "browser.editPath": t("编辑路径", "Edit path"), "browser.loading": t("加载中…", "Loading…"),
    "browser.truncated": t("文件夹过多，仅显示开头部分。", "Too many folders; only the first few are shown."), "browser.showHidden": t("显示隐藏文件", "Show hidden files"),
  };
  return (copy[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => params?.[name] ?? "");
}

export function PiDirectoryBrowser(props: Omit<ComponentProps<typeof DirectoryBrowser>, "t">) {
  return <DirectoryBrowser {...props} t={translate} />;
}
