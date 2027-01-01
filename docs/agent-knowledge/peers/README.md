---
id: peers-domain-index
title: "Multi-Machine Peers & Collaboration (Layer 1)"
layer: domain
triggers: [peers, fleet, delegation, remote-stage, materialize, jobs, coordination]
updated: "2026-12-26"
status: active
---

# 多机协同 Peers（Layer 1）

本目录覆盖 `pi-webapp` 多机协同（Fleet 感知、远程会话委派、远程审批、跨机 Job 物化与 Remote Stage）的核心约束与代码锚点。

## 核心原则

1. **契约先行，跨壳体零泄漏**：所有 Fleet、委派会话与 Job DTO 定义在 `src/contracts/fleet.ts` 与 `src/contracts/workspace-assets.ts`，禁止引入 Node/Pi 运行时或特定插件私有实现。
2. **显式审批与边界隔离**：跨机委派（`PEER_DELEGATE_APPROVAL`）与远端受限交互必须经过宿主确认流；`peer-host-delegation` 严格校验工作区路径与已注册工作区边界。
3. **协同状态集中协调**：`FleetCoordinator`（`src/server/peers/fleet-coordinator.ts`）根据活跃委派自适应轮询周期，并通过 Bridge SSE/NDJSON `fleet` 事件推送统一快照。
4. **远端舞台惰性复用**：`RemoteStageHost` 与 `remote-stage-lru.ts` 控制远端嵌入式舞台的生命周期与缓存上限，避免多机切换导致内存与端口泄漏。
5. **路由变更同步 `pi-qa`**：凡新增或修改 `/api/peers/*` 或 `/api/peer-host/*` 路由，必须同步更新单元与 `pi-qa` 覆盖。

## 核心代码锚点

| 模块 | 职责 | 路径 |
| --- | --- | --- |
| **Wire DTO 契约** | Fleet 机器视图、委派状态、审批与 Job 协议 | `src/contracts/fleet.ts` |
| **Peer Host 委派与快照** | 接收远端委派、状态查询、审批回执与服务端口快照 | `src/server/peers/peer-host-delegation.ts` · `src/server/peers/peer-host-snapshot.ts` |
| **Fleet 协调与客户端** | 聚合多机状态、拉取远端 Job 并向前端推送 `fleet` 事件 | `src/server/peers/fleet-coordinator.ts` · `src/server/peers/peer-adapter-client.ts` |
| **Builtin Peers 工具** | 暴露跨机协同 Agent 工具（委派、读取、状态与物化） | `src/plugins/builtin/peers/server/tools.ts` |
| **前端协同面板与舞台** | Fleet 侧栏、协调面板、委派审批卡与 Remote Stage LRU | `src/client/peers/UnifiedFleetSidebar.tsx` · `src/client/peers/CoordinationPanel.tsx` · `src/client/peers/RemoteStageHost.tsx` |
