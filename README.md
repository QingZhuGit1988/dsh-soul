<div align="center">

# DSH Soul

**CONVERGENCE · 万法合一** — 通用认知共享内存内核 · 本地优先、零 KV-Cache 失效、跨 Agent 一致性记忆系统

*CONVERGENCE — Universal Cognitive Shared-Memory Kernel for DeepSeek Harness (DSH), Claude Code, Cursor, Codex & Antigravity*

[![Release v4.0.0](https://img.shields.io/badge/release-v4.0.0-0969da?style=flat-square)](https://github.com/icyaaaww/dsh-soul/releases/tag/v4.0.0)
[![DSH Compatibility](https://img.shields.io/badge/DSH-%3E%3D0.2.1--rc.2%20%3C0.5.0--0-6e40c9?style=flat-square)](https://github.com/icyaaaww/dsh-soul)
[![Node.js](https://img.shields.io/badge/Node-%3E%3D24-2da44e?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-1f883d?style=flat-square)](#设计保障)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

[快速开始](#快速开始) · [架构总览](#架构总览) · [实测基准](#实测基准) · [核心革新](#v40-核心革新) · [`/soul` 命令参考](#统一-soul-命令参考) · [多宿主 CLI 与 MCP](#多宿主接入-cli-与-stdio-mcp-server) · [独立压缩后端](#独立图压缩后端) · [升级指南](#从-v2x-v3x-平滑升级至-v40)

</div>

---

**DSH Soul v4.0** 是面向 [DeepSeek Harness (DSH)](https://github.com/icyaaaww/dsh-soul) 与 **Claude Code / Cursor / Codex / Antigravity** 的**零依赖通用认知共享内存内核**。基于纯 **Node.js 24+ ESM** 与内置 `node:sqlite`（Schema v12）构建，无需向量数据库或常驻守护进程。

- **跨 Agent 共享与 Semantic MESI 一致性**：多宿主共用同一按仓库隔离的 SQLite 记忆库，支持 HLC 逻辑时钟、2-hop 反向依赖失效广播与仅追加 `[soul-mesi:INVALIDATE]` 提醒（`agent/pre-step` **0** 同步 SQLite 写入）。
- **MemTX 推测式认知事务 + 拜占庭共识**：影子分支隔离未验证推断，提交受证据闸门保护，回滚 **0.0%** 幻觉泄漏并自动生成 Dead-End 抗体；≥2 独立模型家族达成 `[CONSENSUS]` 共识，客观验证通过 `envTruthOverride` 写入 `[AXIOM]`。
- **合取超图 + Merkle-CRDT 同步 + 通用规则投影**：`[soul-hyper]` 多条件合取触发（单条件误报 **0.0%**），离线 Merkle-CRDT 增量同步（可交换、严格幂等、**0** `personal` 隐私泄漏），一键将高置信规则无损投影至 `AGENTS.md` / `CLAUDE.md` / `.cursor/rules/soul.mdc`。
- **零 LLM 热路径与 100% 冻结 KV-Cache 前缀**：`agent/pre-step` p95 **`0.06 ms`**、5,000 节点 `soul_recall` p95 **`12.16 ms`**、30 轮 System Prefix 字节一致率 **`100.0%`**。

---

## 架构总览

DSH Soul v4.0 将多 Agent 记忆协同拆分为 **热路径（`<15 ms · 0 LLM`）**、**回合边界 / 事务提交** 与 **跨机同步 / 多宿主桥接** 三个平面：

```mermaid
flowchart LR
  subgraph Hosts["多宿主接入 (Zero-Daemon)"]
    DSH["DSH Plugin (auto/evolve)"]
    CC["Claude Code Hook/MCP"]
    CU["Cursor Hook/MCP"]
    CX["Codex / Antigravity"]
  end

  subgraph Hot["热路径 Hot Path (0.06-12.16 ms · 0 LLM)"]
    direction TB
    PRE["agent/pre-step · 0 同步 SQLite 写入"] --> L0["冻结 L0 前缀 dsh-soul:l0 · 550 CJK 公平 Token"]
    RET["CJK FTS5 + 4 视图有向 PPR + RRF"] --> L1["L1 Markdown / 共识徽章 [AXIOM]/[CONSENSUS] · -77.3% Token"]
    POST["tools/post-execute Append-Only"] --> SIG["[soul-reflex] + [soul-antibody] + [soul-mesi:INVALIDATE] + [soul-hyper]"]
  end

  subgraph Core["认知内核 (node:sqlite · Schema v12)"]
    direction TB
    MESI["Semantic MESI 总线 · HLC"]
    TX["MemTX 推测事务 · 证据闸门"]
    CONS["拜占庭贝叶斯共识 · envTruthOverride"]
    HY["合取触发超图 · 500 边 p95 0.63ms"]
    DB[("本地 SQLite · 0 runtime deps")]
  end

  subgraph Sync["同步与投影"]
    CRDT["Merkle-CRDT 离线增量同步 · Remove-Wins"]
    RULES["AGENTS.md / CLAUDE.md / .cursor/rules/soul.mdc"]
    DREAM["Auto-Dream (SQLite 租约) · 跳过 tx_id 影子"]
  end

  Hosts --> Hot
  Hot <--> Core
  Core <--> CRDT
  Core --> RULES
  Core <--> DREAM
```

---

## 实测基准

以下均为仓库内自动化基准实机测得结果（可通过 `npm test` 与 `node bench/*.mjs` 直接复现）：

| 维度 | 实测指标 | v4.0.0 实测值 | 对照 / 目标 |
| --- | --- | ---: | --- |
| **热路径延迟** | `agent/pre-step` p50 / p95 | **`0.02 / 0.06 ms`** | 目标 `< 2.00 ms`，`0` 同步写入 |
| **大规模检索** | `soul_recall` p50 / p95（5,000 节点，零嵌入） | **`5.41 / 12.16 ms`** | 目标 `< 15.00 ms` |
| **C8 Hook 沙箱** | `4× C8` 热态 IPC p50 / p95（Windows） | **`1.23 / 2.50 ms`** | 目标 `< 8.00 ms` |
| **KV-Cache 稳定度** | 30 轮 System Prefix 字节一致率 | **`100.0%`** | `0/29` 突变 |
| **回捞 Token 节省** | `soul_recall` L1 Markdown 输出体积 | **`-77.3%`** | 对比原始 JSON 载荷 |
| **EN/ZH 容量偏斜** | `estTokens()` L0 公平度 | **`14.3%`** | 目标 `< 15.0%` |
| **双语召回质量** | Recall@5（60 题 EN/ZH/代码/多跳，零嵌入） | **`100.0% (60/60)`** | **MRR `0.856`**，`spanAt` `30/30` |
| **MESI 一致性** | 跨 Agent 失效准确率 / 自通知 | **`100.0% (1200/1200)`** | `self-notify=0`（SQLite v12 实盘） |
| **MemTX 隔离** | 幻觉泄漏 / Dead-End 抗体留存 | **`0.0% (0/100)` / `100.0%`** | `50/50` 抗体留存 |
| **合取超图** | 500 边 p50 / p95 · 单条件误报 · 命中率 | **`0.50 / 0.63 ms`** | FPR **`0.0%`** · Hit **`100.0%`** |
| **拜占庭共识** | 双家族（`dsh+claude-code`）后验提升 | **`86.56%`** (`[CONSENSUS]`) | 较单家族 `+11.56 pp`，同族 `+6.56 pp` |
| **Merkle-CRDT** | 1,000 节点导出 / 冷合并 / 重叠合并 | **`34.4 / 257.7 / 341.2 ms`** | `636.46 KB` · 可交换 / 严格幂等 |
| **全量自动化测试** | `npm test`（含 v4.0 集成/存储/MESI/共识/CRDT/通用） | **`428/428` pass** | `431` total（`3` skipped，0 fail） |

> [!NOTE]
> `bench/mesi-tx.mjs` 运行在真实磁盘 SQLite v12 WAL Store 上（Windows NTFS `synchronous=FULL` fsync 计入单笔提交）：broadcast p50/p95 `2.954 / 3.116 ms`，drain p50/p95 `2.080 / 3.054 ms`。所有基准均采用本地确定性逻辑与适配器，不将其夸大为开放任务下的端到端真实模型解题率。

---

## v4.0 核心革新

### 1. Semantic MESI 缓存一致性总线 & HLC 逻辑时钟 (`src/mesi.js`)
- 为每个活跃会话记录所读记忆节点版本（`mesi_read_set`，L0 读集在 `turn/end` 冲刷，`agent/pre-step` 保持 0 同步写入）。
- 当任一 Agent（如 `claude-code`）重构或通过 `healNode`/`supersedeConflicts` 推翻旧节点时，自动沿反向 `derived` 边传播 2-hop 失效通知并写入 `mesi_event`（排除源会话自身）。
- 其他 Agent 在 `tools/post-execute` 或 MCP `tools/call` 中仅消费一次 `[soul-mesi:INVALIDATE]` 告警，**0% 系统前缀突变**。

### 2. MemTX 推测式认知事务 (`src/mem-tx.js`)
- 通过 `beginCognitiveTx` 开启 `tx:<txId>` COW 影子分支，所有 `stageShadowNode` 写入的 `tx_id IS NOT NULL` 节点对并发 Agent 与 Auto-Dream **完全不可见**。
- `commitCognitiveTx` 严格校验客观证据（`testPass` / `gitCommit` / `humanConfirmed` / `force`）；`rollbackCognitiveTx` 彻底清理影子分支并可选沉淀 Dead-End 免疫抗体。

### 3. 拜占庭跨 Agent 贝叶斯共识 (`src/consensus.js`)
- 基于独立模型家族（`deepseek` / `anthropic` / `openai` / `google` / `human`）统计 `witness_agents`，防止同族女巫投票伪造共识。
- ≥2 独立家族或人类确认触发贝叶斯共识增益与 `q_value >= 0.90`（`[CONSENSUS]`）；`envTruthOverride` 以编译器/测试/符号哈希等客观事实直接覆盖 LLM 认知（通过标 `[AXIOM]`，推翻则清除徽章且 `q_value <= 0.10`）。

### 4. 合取触发超图 (`src/hypergraph.js`)
- 将规则绑定为 `os`、`runtime`、`path`、`dir`、`glob`、`symbol`、`tool`、`err` 多条件加权合取超边，仅当 `matchedWeight / totalWeight >= threshold`（默认 `0.75`）时追加注入 `[soul-hyper]`，杜绝关键词泛化误报。

### 5. Merkle-CRDT 跨机同步 & 通用规则投影 (`src/crdt-sync.js`, `src/rules-projection.js`)
- 离线导出/合并 JSON 增量包（SHA-256 Merkle Root 校验、HLC LWW-Element-Set、OR-Set 墓碑优先），保证任意顺序合并结果一致且重复导入严格幂等。
- 严格隔离 `privacy_tier = 'personal'` 与未提交影子节点，并执行凭据脱敏。
- 一键将高置信共享规则安全投影至 `AGENTS.md`、`CLAUDE.md` 与 `.cursor/rules/soul.mdc`，100% 保留标记外用户内容。

### 6. DSH `0.4.0-rc.1` 实机修复 & 既有 v3.5 能力全保留
- 修复 `extractToolPaths(exec)`：兼容 DSH `0.4.0-rc.1` 的 `exec.arguments`（对象或 JSON 字符串），恢复实时 `[soul-reflex]`、`[soul-hyper]` 与免疫抗体 `paths_glob` 捕获。
- 修复 `src/skeleton.js`：`CONSTRAINT` 正则新增 `严禁`，确保 `"严禁修改..."` 正确提取为置顶约束。
- 完整保留冻结 L0 前缀、CJK FTS5 + 4 视图有向 PPR、64-bit SimHash 抗体、2-hop 自愈波、多语言 `#symbol` 指纹、`working_frame` 死胡同留存、GNG 拓扑与 Evolution 2.0。

---

## 快速开始

### 环境要求与安装

- **Node.js**：`>= 24`（依赖内置 `node:sqlite` 与 `--permission`）
- **DSH**：`>= 0.2.1-rc.2 < 0.5.0-0`（已验证兼容 `0.4.0-rc.1`、`0.3.0-rc.5` 与 `0.2.1-rc.2+`）

通过 [v4.0.0 Release](https://github.com/icyaaaww/dsh-soul/releases/tag/v4.0.0) 安装：

```powershell
dsh plugin --profile tui add "https://github.com/icyaaaww/dsh-soul/releases/download/v4.0.0/dsh-soul-4.0.0.tgz"
```

> [!WARNING]
> 将 `tui` 替换为你的实际 profile 名称。请务必使用本仓库的 Release 安装包；npm 上的裸名 `dsh-soul` 可能指向另一位作者的项目。

### 零配置启用（`cordis.patch.yml`）

```yaml
- id: dsh-soul
  config:
    profile: tui
    mode: auto # 默认值：auto | lite | evolve | legacy
```

### `mode` 预设对照

| `mode` | 启用能力范围 | 是否需要配置 LLM |
| --- | --- | :---: |
| **`auto`** *（默认）* | 冻结 L0、CJK 混合检索、MESI/MemTX/共识/超图、CRDT 同步、规则投影、反射与 SimHash 抗体、Auto-Dream、`MEMORY.md` 镜像、独立 `C6` 技能、`/soul` CLI | **否**（0 LLM 调用） |
| **`lite`** | 仅保留最小冻结 L0 前缀与原文跨度索引（最低内存占用） | **否** |
| **`evolve`** | 包含 `auto` 全部能力 + Evolution 2.0（`C1–C8`、ACE 原子增量、脏工作区快照验证、可选 Stage 2 Auto-Dream） | **是**（需 `provider` + `model`） |
| **`legacy`** | 保持 v2.3.0 投影卡片（`dsh-soul:memory`）与原始 JSON `soul_recall` 输出，便于灰度对照 | 仅在开启 `evolution.enabled` 时 |

---

## 统一 `/soul` 命令参考

v4.0 提供统一入口 `/soul`，并完整保留 `/mem` 与 `/evolve` 向后兼容别名。

### v4.0 协同、事务、共识与同步

| 命令 | 说明 |
| --- | --- |
| `/soul tx begin [label]` | 开启 `tx:<txId>` MemTX 推测式认知事务 |
| `/soul tx commit <txId> [--force]` | 提交事务（受证据闸门保护，无证据时需 `--force`） |
| `/soul tx rollback <txId> [reason]` | 回滚事务并清除全部影子节点 |
| `/soul tx list` | 查看最近事务状态列表 |
| `/soul mesi` | 查看待投递与最近 Semantic MESI 失效事件及活跃读会话数 |
| `/soul consensus [nodeId]` | 查看拜占庭共识公理清单、Agent 校准画像或指定节点后验信念 |
| `/soul hyper list` | 列出当前作用域的合取触发超边 |
| `/soul hyper add <action> --cond <kind:key,...> [--threshold 0.75]` | 新增合取触发超边（如 `os:win32,glob:src/auth/**`） |
| `/soul export-sync <path>` / `/soul import-sync <path>` | 导出 / 导入 Merkle-CRDT 跨机同步增量包（排除 `personal`） |
| `/soul project-rules [--targets agents,claude,cursor] [--dry-run]` | 将高置信规则幂等投影至 `AGENTS.md` / `CLAUDE.md` / `.cursor/rules/soul.mdc` |

### 日常记忆 CRUD、溯源与镜像

| 命令 | 说明 |
| --- | --- |
| `/soul [status]` | 查看模式、作用域与分支、节点计数、L0 Token 占用、Auto-Dream 与观察窗口 |
| `/soul add <claim> [--pin] [--glob <g>] [--branch]` | 手动录入人工记忆（默认归属基线 `*`，`Q=1.0`） |
| `/soul edit <id> <text>` | 编辑已有节点正文（人工优先，`Q=1.0`） |
| `/soul pin <id>` / `/soul unpin <id>` | 置顶至冻结 L0 前缀或取消置顶 |
| `/soul forget <id> [reason]` / `/soul restore <id>` | 退役并写入防复学墓碑 / 恢复并移除墓碑 |
| `/soul promote <id>` | 将分支局部记忆提升至仓库共享基线（`*`） |
| `/soul recall <query> [--history] [--l2]` | 紧凑 Markdown 表格回捞（显示 `[AXIOM]` / `[CONSENSUS]` / 存疑徽章） |
| `/soul why` | 透明盒打分追踪（`BM25 \| PPR \| Decay A \| Utility Q`） |
| `/soul heal <nodeId> <correction>` | 触发带护栏的 2-hop 自愈波并广播 MESI 失效事件 |
| `/soul sync` / `/soul init --repo` / `/soul export-agents` | 双向 `MEMORY.md` 镜像同步与 `AGENTS.md` 晋升 |
| `/soul fork <branch> [label]` / `/soul discard <branch>` | O(1) COW 分支覆盖层创建 / 丢弃 |
| `/soul log [n]` / `/soul diff <revA> <revB>` / `/soul rollback <revId>` | `mem_rev` 变更历史与回滚 |
| `/soul snapshot [path]` / `/soul dream [--dry-run]` / `/soul doctor [--reindex]` | SQLite `VACUUM INTO` 快照、Auto-Dream 整理与自检 |
| `/soul evolve <status\|diagnose\|run\|diff\|verify\|reopen\|rollback>` | 受控演化 2.0 控制面 |

---

## 多宿主接入 CLI 与 stdio MCP Server

v4.0 内置 `dsh-soul`（别名 `soul`）零依赖 CLI（`bin/dsh-soul.js`），支持 **Claude Code / Cursor / Codex / Antigravity** 一键非破坏性配置合并、生命周期 Hook 桥与零配置 stdio MCP 服务：

```powershell
# 一键安装多宿主 Hook / MCP 配置（先 --dry-run 预览）
dsh-soul install claude-code --dry-run
dsh-soul install cursor
dsh-soul install codex
dsh-soul install antigravity

# 启动零配置 stdio MCP Server（自动基于 cwd/roots/list 解析 Git 作用域）
dsh-soul mcp

# 生命周期 Hook 桥（供 Claude Code / Cursor 等 stdin/stdout 调用）
dsh-soul hook session-start --agent claude-code
dsh-soul hook post-tool --agent claude-code
dsh-soul hook turn-end --agent claude-code
dsh-soul hook pre-compact --agent claude-code

# Merkle-CRDT 离线同步与规则投影
dsh-soul sync-export --out sync-pack.json
dsh-soul sync-import --in sync-pack.json
dsh-soul project-rules --targets agents,claude,cursor --dry-run

# 快照与状态查看
dsh-soul snapshot --db "C:\path\to\evolve.sqlite" --out "C:\path\to\backup.sqlite"
dsh-soul status
```

- **MCP Tools（8 个）**：`soul_recall`、`soul_absorb`、`soul_heal`、`soul_fork`、`soul_reflex`、`soul_check_error`、`soul_working_frame`、`soul_tx`（自动跟踪 `clientInfo.name` 来源并追加排干 MESI 失效事件）。
- **MCP Resources**：`soul://branch/current`（含 `agentId`、`openTxCount`、`pendingMesiCount`）。

---

## 独立图压缩后端

普通插件安装**不会自动替换**宿主默认压缩器。如需启用零 LLM 图压缩后端，请在 profile 中替换原压缩模块：

```yaml
# 先移除 @deepseek-ai/dsh-compaction-basic，再挂载：
- name: dsh-soul/compaction
```

- 与 `dsh-soul` 同进程挂载时，自动通过 Cordis `dshSoulBridge`（`{ store, flush }`）共享数据库并在压缩前先冲刷本轮未落盘事件。
- 独立挂载时，自动以 `readOnly: true` 按路径打开 SQLite，杜绝并发迁移竞态；即使无记忆库也可直接从会话跨度重建约束与可寻址目录。
- 全程 `llmStreamCall: false`，零模型费用；预算按跨度 20% 钳制在 `600–3000` 字节，低于 `1200` 字节框架阈值时显式拒绝，避免反向膨胀。

<details>
<summary><strong>演化 2.0 八大组件（C1–C8）能力一览</strong></summary>

| 组件 | 存储位置 | 接入与运行机制 |
| --- | --- | --- |
| **C1 工作方式** | `system.md` | 静态注入（`order 900`），ACE 原子增量编辑，保护锚定区 |
| **C2 护栏** | `guardrails.md` | 静态注入（`order 910`），不越权修改宿主审批策略 |
| **C3 记忆策略** | `memory.md` | 静态注入（`order 930`），与图记忆解耦 |
| **C4 工具指引** | `tools.md` | 静态注入（`order 920`），支持单条精准修订 |
| **C5 委派指引** | `subagents.md` | `evolve_catalog` + `evolve_delegate` 驱动真实子代理委派并汇总预算 |
| **C6 技能** | `skills/<name>/SKILL.md` | 注册至宿主 `ctx.skills` provider；`mode: auto` 下即可脱离 `llm.stream` 独立提供 |
| **C7 脚本** | `scripts/<name>.mjs` | `evolve_script` 独立纯函数沙箱执行 JSON 转换（无网络/文件/环境变量） |
| **C8 反馈 Hook** | `hooks/<name>.mjs` | 常驻 `--permission` 热池响应 `tools/post-execute`，追加非阻塞建议（`1.44 ms` p95） |

</details>

---

## 从 v2.x / v3.x 平滑升级至 v4.0

1. **升级前备份**：停止正在读写该库的实例，备份对应 profile 目录下的 `evolve.sqlite`（含 `-wal` / `-shm` 文件）。
2. **原子无损迁移（Schema v9 → v10 → v11 → v12）**：首次启动 `dsh-soul v4.0` 时自动完成：
   - 既有 v10/v11 结构无损保留（`span_ref`、`tombstone`、`node_vec`、`node_fts`、`working_frame`、`antibody`、`gng_unit`、`gng_edge`、`mem_branch`、`mem_rev`）。
   - v12 新增 `mesi_read_set`、`mesi_event`、`mem_tx`、`hyperedge`、`hyperedge_cond`、`agent_profile` 表，以及 `version`、`agent_id`、`belief_alpha`、`belief_beta`、`witness_agents`、`env_verified`、`privacy_tier`、`hlc`、`tx_id` 列（全部纳入 `RESTORABLE_NODE_COLS` 支持 `mem_rev` 回滚）。
   - 主检出项目的 `projectScope` 哈希与 v2.3.0 / v3.x **100% 逐字节一致**。
3. **灰度兼容与回退**：如需保留 v2.3.0 卡片格式与原始 JSON 回捞，配置 `mode: 'legacy'`。旧版二进制无法打开 Schema v12 数据库，如需降级请恢复升级前备份。

---

## 设计保障

- **零 npm 运行时依赖**：纯 Node.js 24+ ESM + 原生 `node:sqlite`，无外部向量服务或二进制编译痛点。
- **本地优先与入库脱敏**：所有记忆、原文跨度与审计账本仅保存在本地 SQLite，落盘前统一执行凭据/Token 脱敏。
- **默认零仓库污染**：`MEMORY.md` 镜像与数据库均存放在 `DSH_HOME/dsh-soul/<profile>/` 下，绝不自动在业务仓库生成未追踪文件。
- **热路径绝不偷调 LLM**：`mode: auto` 与 `dsh-soul/compaction` 保持 100% 确定性零模型调用；付费演化与 Stage 2 反思必须显式开启并受硬预算上限保护。
- **人类最终决定权**：透明盒 `/soul why`、人工编辑覆盖、`MEMORY.md` 双向同步与防复学墓碑保证记忆系统始终可控、可解释、可撤销。

---

## 项目结构与本地验证

<details>
<summary><strong>目录结构总览</strong></summary>

```text
dsh-soul/
├─ index.js                  主插件入口：mode 预设、冻结 L0、事件、工具、/soul 命令与遥测
├─ compaction.js             独立图压缩入口（复用 dshSoulBridge 或只读 SQLite）
├─ bin/dsh-soul.js           零依赖 CLI（mcp / hook / install / sync-* / project-rules / snapshot / status）
├─ cordis.patch.yml          DSH 零配置默认挂载片段（mode: auto）
├─ src/
│  ├─ store.js               SQLite Schema v12、原子迁移、MESI/MemTX/共识/超图/CRDT CRUD
│  ├─ mesi.js                Semantic MESI 缓存一致性总线与 HLC 逻辑时钟
│  ├─ mem-tx.js              MemTX 推测式认知事务、证据闸门与血缘回滚
│  ├─ consensus.js           拜占庭跨 Agent 贝叶斯共识与 envTruthOverride
│  ├─ hypergraph.js          合取触发超图与 [soul-hyper] 格式化
│  ├─ crdt-sync.js           Merkle-CRDT 离线增量同步（LWW + Remove-Wins）
│  ├─ scope-resolver.js      纯 node:fs 零子进程 Git / worktree 作用域解析
│  ├─ hook-bridge.js         多宿主生命周期 Hook 桥（Claude Code / Cursor / Codex / Antigravity）
│  ├─ host-installer.js      多宿主非破坏性配置生成器与合并安装器
│  ├─ rules-projection.js    AGENTS.md / CLAUDE.md / .cursor/rules/soul.mdc 无损规则投影
│  ├─ mcp-server.js          零配置 v4.0 stdio MCP 服务（8 工具 + MESI 自动排干）
│  ├─ memory.js              冻结 L0、双时态信念修正、准入闸门、引用感知 MemRL 与回捞编排
│  ├─ reflex.js / antibody.js Append-Only 反射注入与 64-bit SimHash 错误免疫抗体
│  ├─ healer.js / symbol-hash.js 2-hop 自愈波、3+1 护栏与多语言 #symbol 哈希校验
│  ├─ working-frame.js       跨压缩 working_frame 死胡同与假设留存
│  ├─ embedder.js / gng.js / submodular.js 128d 本地哈希向量、在线 GNG 脑叶拓扑与次模 L0 打包
│  ├─ graph-search.js        CJK 混合 FTS5 + 4 视图有向 PPR + RRF 融合 + 共识徽章
│  ├─ graph-memory.js        FadeMem 衰减、MemRL 复合重排与图动力学
│  ├─ dream.js               分脑 Auto-Dream 整理引擎与 SQLite 租约调度
│  ├─ mirror.js              外部/仓库内双向 MEMORY.md 镜像、AGENTS.md 去重与晋升
│  ├─ format.js              紧凑 L1/L2 Markdown、MESI/MemTX/共识/超图/CRDT 格式化
│  ├─ skeleton.js            JSON/apply_patch 参数解析、严禁约束提取与骨架压缩
│  ├─ span-index.js          增量 FTS5 原文跨度索引（Top-24 IDF 长中文查询支持）
│  ├─ component-worker.js    常驻 --permission 沙箱 C8 Hook 热池
│  ├─ evolve.js / edit.js    Evolution 2.0、ACE 原子增量、重开与门控验证
│  └─ collaboration.js / topics.js / compaction.js / ...
├─ harness/default/          C1–C5 默认框架指引
├─ tests/                    431 项单元、回归、v3/v3.5/v4.0 全模块与真实宿主集成测试
├─ bench/                    延迟、KV-Cache、双语召回、MESI/MemTX、共识/超图、CRDT 同步等基准
└─ docs/                     历史设计与验证记录
```

</details>

```powershell
# 语法检查与完整自动化测试
npm run check
npm test

# 交互演示与基准复现
npm run demo
npm run bench
node bench/latency.mjs
node bench/bilingual-recall.mjs
node bench/cache-tokens.mjs
node bench/self-healing.mjs
node bench/belief-revision.mjs
node bench/reflex-zero-roundtrip.mjs
node bench/antibody-repeat-error.mjs
node bench/refactor-torture.mjs
node bench/evolution-ace.mjs
node bench/mesi-tx.mjs
node bench/consensus-hypergraph.mjs
node bench/crdt-sync.mjs

# 指定真实 DSH 宿主运行集成验证（支持 0.2.1-rc.2+、0.3.0-rc.5 及 0.4.0-rc.1）
$env:DSH_TEST_PACKAGE = 'C:/path/to/node_modules/@deepseek-ai/dsh/package.json'
npm run test:host
```

更多版本脉络与历史验证请参阅 [更新日志 (CHANGELOG.md)](CHANGELOG.md)、[2.1 发布说明](RELEASE-2.1.md) 以及 [`docs/`](docs/)。

---

## License

[MIT](LICENSE) © 2026 [icyaaaww](https://github.com/icyaaaww)
