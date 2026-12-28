export interface HostedProblem {
  code?: string;
  message: string;
}

/** One actionable message per failure; raw diagnostics remain inspectable, not repeated. */
export function hostedProblemText(problem: HostedProblem, installed: boolean, t: (zh: string, en: string) => string): string {
  const messages: Record<string, string> = {
    metadata_not_found: t("未找到该插件包或暂未发布。请检查包名或稍后重试。", "Package not found or not currently published. Check the name or try again later."),
    tarball_not_found: t("发行文件暂不可用。请重新检查或稍后重试。", "The release file is unavailable. Check again or retry later."),
    no_compatible_version: t("暂无适用于此软件版本的插件。稍后可重新检查。", "No compatible release for this app version. Check again later."),
    invalid_catalog: t("该 npm 包未提供兼容的 pi-webapp v2 插件清单，无法作为工作台插件安装。", "This npm package does not declare a compatible pi-webapp v2 plugin manifest."),
    registry_invalid: t("插件源返回的数据格式无效，请稍后重试。", "The plugin registry returned invalid metadata. Please try again later."),
    registry_unreachable: t("暂时无法访问下载服务。请检查网络后重试。", "Cannot reach the download service. Check your network and retry."),
    download_cancelled: t("下载已取消。", "Download cancelled."),
    incompatible_plugin: t(
      "插件版本与当前宿主不兼容（宿主版本范围或所需能力不匹配）。若正在使用本地开发目录，请更新本地源码并重新构建，或从 hosted-dev.json 移除后切换回官方版本。",
      "This plugin build is incompatible with the current host (host range or required capabilities mismatch). If using a local dev directory, update and rebuild it, or remove it from hosted-dev.json to switch back to the official release.",
    ),
    unreviewed_tool: t(
      "插件导出的工具清单与当前宿主审核策略不一致。若正在使用本地开发目录，请同步最新源码并重新构建，或从 hosted-dev.json 移除后切换回官方版本。",
      "The plugin's tool set does not match the current host's reviewed policy. If using a local dev directory, sync and rebuild the plugin, or remove it from hosted-dev.json to switch back to the official release.",
    ),
    view_barrier: t("尚未完成所有视图的保存确认，操作已停止。请先处理本页的刷新前视图记录，并检查仍打开的编辑器，然后重试。", "Save confirmation is still pending for some views, so the operation stopped. Review previous-view records on this page and any open editors, then retry."),
    no_rollback_version: t("没有可回滚的已安装历史版本。", "No earlier installed version is available to roll back to."),
    runtime_owned: t("插件运行时被其他宿主或遗留锁占用，当前无法打开或卸载。请停止所有宿主并校验备份后，按恢复说明处理；重新安装不会清除此锁。", "Another host or a retained ownership lock blocks this runtime, including opening and uninstalling. Stop all hosts, verify a backup and follow recovery instructions; reinstalling does not clear the lock."),
    gc_recovery_required: t("检测到未完成的插件状态切换记录（如残留 fork.json 或状态日志）。为避免数据丢失，系统不会自动清理；请停止所有宿主并备份数据后，按离线恢复说明（docs/hosted/hosted-update-recovery.md）处理。", "An unfinished plugin state transition record (such as an unresolved fork.json or journal) was detected. To prevent data loss, it is not cleared automatically; stop all hosts, verify a backup, and follow the offline recovery guide (docs/hosted/hosted-update-recovery.md)."),
    invalid_storage: t("插件本地状态元数据异常，原始字节已保留。请停止所有宿主并备份数据后，按离线恢复说明检查本地存储目录。", "Plugin local storage metadata is invalid; original bytes were preserved. Stop all hosts, back up your data, and inspect local storage using the offline recovery guide."),
  };
  const text = messages[problem.code ?? ""] ?? t("操作未完成。请查看诊断信息后重试。", "Operation did not finish. Review diagnostics and retry.");
  return (installed && ["metadata_not_found", "tarball_not_found", "no_compatible_version", "registry_unreachable", "download_cancelled"].includes(problem.code ?? "") ? t("更新未完成，当前插件及数据已保留。", "Update did not finish; current plugin and data retained. ") : "") + text;
}
