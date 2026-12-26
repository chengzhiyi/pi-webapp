# pi-webapp Agent Guide (Layer 0)

`pi-webapp` 是面向浏览器与 Electron 桌面端的本地优先个人 Agent 工作台（`src/ui/`、`src/client/`、`src/server/`、`src/plugins/builtin/`、`shared/`、`desktop/`、`bin/`、`web/`）。

## 渐进式知识加载（L0 → L3）

1. **L0（本文件）**：只放全局红线与领域路由。
2. **L1（[INDEX.md](INDEX.md)）**：由 `scripts/verify/knowledge-guard.mjs` 自动生成的全部活跃 L2 文档检索索引（含 `id` / `layer` / `triggers`）。
3. **L2（`docs/`）**：按领域匹配后再读，避免冷启动全量加载。
4. **L3（[docs/archive/README.md](docs/archive/README.md)）**：冻结历史快照与取证日志，默认不加载。

## 全局硬红线

- **零单插件特判**：宿主核心（`src/`、`shared/`、`desktop/`、`bin/`）严禁新增单个官方/第三方插件硬编码或特判分支；扩展点不足只允许升级 `@chengzhiyi/pi-web-protocol`（由 `test/architecture/architecture.test.ts` 守卫）。
- **QA-with-Code**：凡新增或修改 `/api/*` 路由、服务端核心服务、Hosted 能力或协议交互，必须同步更新单元测试与 `pi-qa` 覆盖，防止未覆盖路由基线回退。
- **公开仓零泄漏**：禁止出现本机绝对路径（真实 `/Users/<name>/`）、私有仓引用或凭据/Token（由 `test/architecture/knowledge-guard.test.ts` 守卫）。
- **分支与发版边界**：日常开发 PR 面向 `alpha`（仅 CI 验证）；`main` 为发版分支，未经人工批准禁止合入或触发发版。

## 领域知识路由（When to read）

| 领域 | 触发场景（When to read） | 入口文档 |
| --- | --- | --- |
| **UI 设计规范** | 改动布局、融合顶栏、侧边栏 Rail、主题 Tokens 或交互控件时 | [docs/agent-knowledge/design/README.md](docs/agent-knowledge/design/README.md) |
| **系统架构与内置插件** | 理解前后端桥接、Builtin 插件归属、本地文件动作与资源边界时 | [docs/architecture.md](docs/architecture.md) |
| **Hosted 插件宿主** | 改动插件安装、CSP iframe、Worker、Capabilities、锁定与恢复时 | [docs/agent-knowledge/hosted/README.md](docs/agent-knowledge/hosted/README.md) |
| **多机协同 Peers** | 改动 Fleet 状态、跨机委派会话、远程审批或 Remote Stage 时 | [docs/agent-knowledge/peers/README.md](docs/agent-knowledge/peers/README.md) |
| **Pi Hub 与隐私诊断** | 改动无 SDK 遥测、脱敏 Allowlist、Source Map 上传或 Hub 开关时 | [docs/diagnostics.md](docs/diagnostics.md) |
| **桌面壳体与兼容性** | 改动 Electron 窗口/IPC/更新器、协议兼容或 macOS 小范围测试说明时 | [docs/desktop.md](docs/desktop.md) · [docs/desktop-testing.md](docs/desktop-testing.md) |
| **CI、发版通道与验证** | 改动 CI 矩阵、`alpha`/`main` 发版流程、指纹校验或 Smoke 门禁时 | [docs/ci/ci.md](docs/ci/ci.md) · [docs/release-channels.md](docs/release-channels.md) |
| **架构决策记录 (ADR)** | 涉及终端、Git Review、滚动策略、桥接契约或目录分层历史决策时 | [docs/decisions/](docs/decisions/) |

## 常用验证命令

```sh
npm run lint && npm run check && npm test
node scripts/verify/knowledge-guard.mjs --check
```
