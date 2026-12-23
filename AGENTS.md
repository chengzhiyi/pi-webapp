# pi-webapp Agent Guide

`pi-webapp` 是一个同时面向浏览器与 Electron 桌面端的统一前端应用（`src/ui/` 与 `src/client/` 负责 UI 与前端业务，`src/server/` 负责服务端，`src/plugins/builtin/` 负责内置垂直切片插件，`shared/` 负责跨壳体共享内核，`desktop/` 与 `bin/` 负责桌面壳与 CLI 启动器，`web/` 负责 Vite 入口与产物，`docs/` 负责对内工程文档与知识库，`website/` 负责对外 VitePress 用户文档站）。

## 渐进式知识加载规则（Progressive Disclosure）

本项目采用**按需分层加载**的知识沉淀体系，请遵循以下原则：

1. **先匹配再读取**：不要一次性通读全部文档；根据当前任务涉及的领域，从下方索引表中只读取命中的入口文档（Layer 1）。
2. **按需下钻**：阅读领域入口后，仅当任务涉及具体子专题时，再读取对应的专题细节文档（Layer 2）。
3. **以代码与规范双重校验**：文档中的代码锚点用于快速定位，改动前仍以当前仓库实际代码为准。

---

## 项目知识索引（Knowledge Index）

| 领域 | 触发场景（When to read） | 入口文档 |
| --- | --- | --- |
| **UI 设计规范** | 修改或新增 UI 布局、顶栏、侧边栏、桌面窗口框架、原生全屏、配色、圆角、边框、交互控件，或评审视觉设计时 | [docs/agent-knowledge/design/README.md](docs/agent-knowledge/design/README.md) |
| **系统架构** | 理解前后端通信、插件宿主、工作区与会话状态流转时 | [docs/architecture.md](docs/architecture.md) |
| **桌面端机制** | 修改 Electron 窗口、窗口状态与全屏 IPC、更新器、本地文件权限、预览或原生集成时 | [docs/desktop.md](docs/desktop.md) |
| **架构决策记录 (ADR)** | 涉及终端、Git Review、滚动策略、桥接协议或侧边栏历史决策时 | [docs/decisions/](docs/decisions/) |

---

## 扩展项目知识沉淀（How to Extend）

未来新增领域知识（如测试规范、插件开发规范、发布流程、状态管理约定等）时，请按以下结构沉淀，保持 `AGENTS.md` 长期精简：

```text
AGENTS.md                                  # Layer 0: 轻量路由索引（只写触发条件与入口链接）
docs/agent-knowledge/
  <domain>/
    README.md                              # Layer 1: 领域核心原则（5 条以内）+ 子专题路由表
    <topic>.md                             # Layer 2: 具体规范、尺寸/约束、Do/Don't、代码锚点
```

- **新增专题**：在对应 `<domain>/` 下新增 `<topic>.md`，并在该领域 `README.md` 的子专题表中注册。
- **新增领域**：在 `docs/agent-knowledge/` 下新建 `<domain>/README.md`，并在本文件上方「项目知识索引」中增加一行路由。
