# pi-mcp-gateway 设计文档

日期：2026-12-26。状态：已批准（用户确认）。

## 目标

把多个下游 MCP 服务器（stdio / HTTP）聚合为**一个** streamable HTTP 端点。所有 pi 会话（未来的 pi-cockpit 页面、终端里的 `pi`）都只连 gateway，下游 MCP 进程全局只跑一份。

## 背景

pi 每个会话各自拉起自己的 stdio MCP 子进程（stdio MCP 协议天然"一连接一进程"）。N 个会话 × M 个服务器 = N×M 个进程。gateway 解决重复：下游只有 gateway 连，pi 全连 gateway。

## 架构

```
pi × N ──→ gateway (Node+TS, 常驻) ──→ 下游 MCP 服务器们（各一份）
           官方 @modelcontextprotocol/sdk
           Client 侧连下游 / Server 侧暴露 /mcp 端点
           下游工具聚合 + 前缀路由 <下游名>_<工具名>
额外: GET /health — 下游状态/工具数/错误（未来 cockpit 状态面板的数据源）
```

pi 接入（`~/.pi/agent/mcp.json` 或项目 `.pi/mcp.json`）：

```json
{ "mcpServers": { "gateway": { "url": "http://127.0.0.1:8950/mcp" } } }
```

## 关键决策

| 决策 | 选择 | 理由 |
|---|---|---|
| 技术栈 | TypeScript + Node ≥20 + `@modelcontextprotocol/sdk@^1.32.3`（1.x 经典包，非 2.x 拆分包） | 1.x 文档/示例最全、经过大量实战；2.x 拆分包太新，以后可迁移 |
| HTTP 层 | `node:http`，不引 express/hono | 只有一个 `/mcp` 端点 + `/health`，零额外依赖 |
| 上游 Server | 低层 `Server` 类（非 `McpServer`）+ `setRequestHandler` | 纯转发下游 JSON Schema，避免 zod 重新声明动态工具 schema |
| 下游 Client | `Client` + `StdioClientTransport`（stdio）/ `StreamableHTTPClientTransport`（HTTP） | SDK 标准路径；SDK 内部用 cross-spawn，Windows 上 `npx`/`uvx` 直接可用（已核实 1.32.3 源码） |
| 会话模型 | stateful：每会话一个 `StreamableHTTPServerTransport`（`sessionIdGenerator: randomUUID`），`Map<sessionId>` 管理，DELETE 关闭 | SDK 官方推荐模式；可向客户端推 `tools/list_changed` |
| 工具命名 | 聚合名 = `<下游名>_<工具名>`；精确字符串冲突：先注册者胜出，冲突记入 /health 并告警（工具异步到达，不宜启动即失败） | pi 侧最终名为 `mcp__gateway__<聚合名>` |
| 断线重连 | 下游掉线→工具标记不可用，指数退避重连（1s 起，×2，上限 30s）；重连成功→刷新工具表→上游广播 `tools/list_changed` | pi 自身也有容错，两层配合 |
| 调用失败 | 下游不可达/未知工具 → 返回 `isError: true` 的 CallToolResult（文本说明原因），不抛 JSON-RPC 错 | 模型读得到原因，体验更好 |
| 调用超时 | 每下游 `timeout` 秒（默认 60，兼容 pi 默认），`resetTimeoutOnProgress: true` | |
| 配置 | `gateway.json`：顶层 `mcpServers`，**与 pi 的 mcp.json 条目格式完全兼容**（可整段拷贝）；顶层另可写 `port`（默认 8950）、`host`（默认 127.0.0.1）；env/headers 值支持 `${VAR}` 展开（未定义变量→该条目跳过并上报） | 迁移零成本 |
| 无效条目 | 跳过并上报（health 标出），不阻塞其余下游启动 | 与 pi "invalid entries are reported and skipped" 行为一致 |
| 自定义工具 | 预留：聚合层就是一个工具注册表，cockpit 的页面工具以后作为特殊的"本地下游"注册进来 | v1 不做插件系统 |
| 环境变量展开、enabled、listChanged 通知 | `enabled:false` 条目保留在配置、不连接、health 显示 disabled；下游 `ToolListChangedNotification` → 重新拉取 → 上游广播 | 对齐 pi 行为 |

## 非目标（v1）

- 无鉴权（仅本机使用，host 默认 127.0.0.1）
- 无配置 UI、无下游热重载（改配置重启进程生效）
- 不支持 legacy SSE transport
- 不写用户 `~/.pi/agent/mcp.json`（接入由用户手动完成）
- 不做 OAuth 下游登录（headers/auth 直接透传，足够 v1）

## 交付物

- 独立项目 `C:\Users\zhouchi\.codes\pi-mcp-gateway\`，pnpm，`pnpm dev` / `pnpm test` / `pnpm build`
- CLI：`pi-mcp-gateway [--config <path>] [--port <n>] [--host <h>]`，SIGINT/SIGTERM 优雅退出
- 核心逻辑 TDD：config 解析、下游连接/重连（InMemoryTransport 单测）、聚合路由、上游 HTTP 会话（真实 StreamableHTTPClientTransport 集成测）、真实 stdio 下游 e2e
- README（含 pi 接入说明）+ `gateway.example.json`

## 实施计划

见 `docs/superpowers/plans/2026-12-26-pi-mcp-gateway.md`。
