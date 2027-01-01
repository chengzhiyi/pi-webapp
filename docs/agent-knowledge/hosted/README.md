---
id: hosted-domain-index
title: "Hosted Plugin Host (Layer 1)"
layer: domain
triggers: [hosted, plugin, iframe, csp, capabilities, lifecycle, worker, recovery, official-catalog]
updated: "2026-12-26"
status: active
---

# Hosted Plugin Host（Layer 1）

本目录汇总 `pi-webapp` 零侵入 Hosted 插件宿主（`@chengzhiyi/pi-web-protocol`）的核心原则与专题路由。

## 核心原则

1. **零单插件特判**：宿主只依赖 `@chengzhiyi/pi-web-protocol` 与插件 `package.json#piWebapp` 自描述清单，禁止在宿主核心硬编码单个官方/第三方插件分支（`test/architecture/architecture.test.ts` 守卫）。
2. **强隔离 CSP 与离线校验**：Hosted 视图在独立沙箱 iframe 与严格 `HOSTED_FRAME_CSP` 下运行，仅加载经 SHA-512 与资源清单校验的本地离线包。
3. **进程级 Worker 与能力经纪人**：工具/后端能力在受控子进程 Worker 中运行，由宿主 Capability Broker 统一执行权限审批、密文隔离与作用域校验。
4. **崩溃安全的所有权与显式恢复**：`runtime.lock` 与视图确认基于身份绑定与字节指纹恢复，禁止按 PID 消失偷锁或静默覆盖状态。
5. **官方插件目录只提供元数据**：`src/server/plugins/hosted/catalog/official-plugins.json` 仅作离线推荐元数据与首次引导激活预设，不构成宿主运行时耦合。

## 专题索引（按需阅读）

| 专题 | 适用场景 | 文档 |
| --- | --- | --- |
| **运行时与隔离架构** | 修改 Worker 启动、协议适配、工具接线或安装校验时 | [hosted-plugin-runtime.md](../../hosted/hosted-plugin-runtime.md) · [hosted-plugin-installation.md](../../hosted/hosted-plugin-installation.md) |
| **能力与多视图传输** | 改动 Capabilities、Declarative UI、工具卡片或确认流时 | [hosted-plugin-capabilities-rfc.md](../../hosted/hosted-plugin-capabilities-rfc.md) · [hosted-multiview-transport.md](../../hosted/hosted-multiview-transport.md) · [hosted-tool-ui.md](../../hosted/hosted-tool-ui.md) |
| **崩溃恢复、所有权与 GC** | 排查 `runtime_owned` 锁冲突、离线恢复、更新回滚或资源清理时 | [hosted-crash-safe-ownership.md](../../hosted/hosted-crash-safe-ownership.md) · [hosted-update-recovery.md](../../hosted/hosted-update-recovery.md) · [hosted-plugin-gc.md](../../hosted/hosted-plugin-gc.md) |
| **生产接入与生命周期验收** | 理解 Hosted 启动、热插拔生命周期与历史配对更新边界时 | [hosted-production-bootstrap.md](../../hosted/hosted-production-bootstrap.md) · [hosted-confirmation-lifecycle.md](../../hosted/hosted-confirmation-lifecycle.md) |
