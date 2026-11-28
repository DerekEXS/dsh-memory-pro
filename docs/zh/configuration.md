# 配置

`dsh-memory-pro` 的配置是插件行上的一个对象。schema 定义在 `src/config.ts`，由 Schemastery 在加载时
校验：所有字段都可省略、都有默认值，`config: {}` 合法，会以可用的降级状态启动（关键词检索、手动保存
与保险库可用；在配置模型路由与 provider 之前不会自动抽取）。

Web 设置页可以把**白名单子集**持久化为数据库覆盖值。它们会立即回显，并在插件下次重载后生效；其余值
始终来自插件配置行，配置行是权威来源。

```jsonc
{
  "plugins": {
    "dsh-memory-pro": {
      "dataDir": "",
      "injection": { "injectMaxTokens": 1200 },
      "embedding": { "model": "text-embedding-v4", "baseURL": "https://…/v1", "apiKeyRef": "bailian" }
    }
  }
}
```

外层包装取决于你的 DSH profile 格式；真正重要的是插件 `config` 键下的对象。

## 顶层

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `dataDir` | `""` | 记忆数据库目录。空 = `<DSH_HOME>/memory-pro`；支持 `~`；相对路径按进程工作目录解析。 |

## `write` 与 `access`

`write.projectOnly` 是旧的 project-only 开关；`access` 是工具执行 ACL。**未配置 `access`** 的
桌面 root agent 可信，保留完整读写与 delete/update/export 能力；`allowImport` 不会让模型导入
变得可用。ACP worker、子代理与开启 `write.projectOnly: true` 的 actor 受限，默认只能 project-only
读写，四项能力全部关闭。子代理默认不再继承 session 的 global/user scope。一旦显式配置 `access`，
省略的每个 `allow*` 都是 `false`，桌面 root 也不例外。

| 字段 | 有效默认值 | 含义 |
| --- | --- | --- |
| `write.projectOnly` | `false` | 为 `true` 时把 actor 变为 project-only，而不是保留可信 root 的不受限身份。 |
| `write.source` | `""` | 由服务端盖章的新行写入来源（如 `acp`），模型不能覆盖。 |
| `access.readScopes` | 省略整个 `access` 时为全部 scope；否则为 `["global", "user", "project"]`，再按 actor 策略收窄 | 受限模型/注入 actor 可读 scope；读取权限不继承写入权限。 |
| `access.writeScopes` | 省略整个 `access` 时为全部 scope；否则为 `["global", "user", "project"]`，再按 actor 策略收窄 | 受限模型 actor 可写 scope；更新必须让前后状态都位于 `writeScopes`，pin/unpin/restore 在写锁内重查当前行；两条路径都通过相应的行级读写检查。 |
| `access.allowDelete` | 仅可信 root 省略整个 `access` 时为 `true`；否则为 `false` | 显式允许模型删除；仍需通过行级 ACL 与受保护行规则。 |
| `access.allowUpdate` | 仅可信 root 省略整个 `access` 时为 `true`；否则为 `false` | 显式允许模型更新分类、pin/unpin 与 restore；仍需通过行级 ACL 与受保护行规则。 |
| `access.allowImport` | 仅可信 root 省略整个 `access` 时为 `true`；否则为 `false` | `memory_import` 的能力门；该操作本身仅 UI/internal 可用，所有模型 actor（包括可信 root）均拒绝。 |
| `access.allowExport` | 仅可信 root 省略整个 `access` 时为 `true`；否则为 `false` | `memory_export` 的能力门；该操作本身是整库备份，仍仅 root/UI 可用。这是控制已接受的明文导出风险的开关。 |

受限 actor 默认没有 delete/update/import/export 能力，只能绑定当前 project key 与其配置的
visibility 规则，也不能让非 project 行指向其项目之外。子代理默认 project-only，不再继承 session 的
global/user scope；`injection.subagentIncludeUser` 可按 ACL 保留非 project scope（含 user），但能力
默认关闭与行级检查仍生效。工具参数永远不能创建 scope 或 project 权限。任何模型 actor（包括可信
root 模型）都不能设置或提升 `visibility: "global"`；这仍是可信 UI/内部操作。更新时变更前后状态都
必须位于 `writeScopes`，并通过两种状态各自的行级检查。pin/unpin/restore 拒绝时先回滚，再写值安全
的拒绝审计。

`memory_stats` 经授权后只统计 actor 可见行；库大小与 provider 健康仍是全库诊断信息。受限
stats 当前逐行读取整个 `memories` 表并在 JS 中过滤，这是已知性能余量，不宣称已实现 SQL 聚合
优化。整库 `memory_reindex` 仅 root/UI 可用，因此受限 actor 不会重嵌入不可访问的行。
`memory_import` 仅 UI/internal 可用并拒绝所有模型（含可信 root）；`memory_export` 仍仅 root/UI
可用。`memory_import` 的工具描述本身声明了该 UI/internal-only 边界与对所有模型 actor 的
`access-denied` 拒绝，模型不会被邀请发起必然失败的调用。两个数据工具的能力拒绝统一返回
`access-denied`。Owner UI 仍是可信用户 actor，但不能把
`fact`/`event` 行创建或提升为 `decision`，也不能设置或修改机器管理的 kind；decision 仅由
extraction 创建。

ACP 的典型配置应显式写出 ACL，而不是只依赖 `write.projectOnly`：

```jsonc
"write": { "projectOnly": true, "source": "acp" },
"access": {
  "readScopes": ["project"],
  "writeScopes": ["project"],
  "allowDelete": false,
  "allowUpdate": false,
  "allowImport": false,
  "allowExport": false
}
```

## `injection`

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 自动注入总开关。`false` 同时关闭项目区块。 |
| `injectMaxTokens` | `1200` | 整个注入记忆区块的 token 预算。 |
| `l1MaxItems` | `12` | 旧名称：区块选取的 L1 物理层行数上限。每行只渲染 `l0`，不注入 `l1` 详情；`0` 表示不选行。 |
| `l1MaxTokens` | `1200` | 这些 L1 物理层行所渲染的 `l0` 摘要 token 预算；`0` 表示不选行。它不会开启 `l1` 详情注入。 |
| `promotedL1MaxItems` | `4` | 每个区块中自动升层（非 pinned）的 L1 物理层行数上限；pinned 不受此限制。 |
| `l1MinRelevance` | `0.2` | 自动升层的 L1 物理层行最低归一化相关性；pinned 不受限制，`0` 关闭门控。 |
| `order` | `100` | 静态记忆使用说明在 system prompt 中的顺序。 |
| `includeProjectMemories` | `true` | 是否注入当前 workspace 的 project scope 记忆。 |
| `includeProjectIndex` | `true` | 是否注入 `<project-context>` 区块。 |
| `projectIndexMaxEntries` | `50` | 项目区块中最多列出的索引文件数。 |
| `subagentIncludeUser` | `false` | 子代理默认 project-only；为 `true` 时可按 ACL 保留非 project scope（含 user），能力默认关闭与行级检查仍生效。 |

### `injection.decisions`

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `false` | 预留的权威 decision 通道。v0.8.0 即使配置或覆盖值要求 `true` 也强制关闭，并记录警告。 |
| `maxItems` | `3` | 预留的每轮 decision 条数上限。 |
| `maxTokens` | `500` | 预留的 decision 区块 token 预算。 |
| `minScore` | `0.35` | 预留相关性门槛；通道启用前必须实现并测试。 |

自动记忆注入只渲染 `l0`。`l1` 详情通过 `memory_get` 与记忆详情视图获取，不自动注入。`l2`
原文证据可通过 `memory_search` 检索，但只返回证据编号与有界片段，绝不返回完整 provenance
对象，也绝不自动注入。读取完整原文必须显式调用 `memory_get({ includeEvidence: true })`。
相关的 `broad` 行在 actor ACL 允许时，也可进入有上限、相关性门控的 cross-scope 注入通道。

## `tiers`

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `l1IdleDays` | `7` | 未 pin 的 L1 记忆空闲多少天后降级。 |
| `l2IdleDays` | `30` | 未 pin 的 L2 记忆空闲多少天后降级。 |
| `promoteHits` | `3` | 晋升窗口内需要的命中次数。 |
| `promoteWindowDays` | `30` | 统计命中的窗口。 |
| `l3ReviveWindowDays` | `30` | L3 命中被视作有效复活信号的时间窗口。 |
| `forgetAfterDays` | `90` | 冷记忆多少天后归档/遗忘。 |
| `l3FallbackThreshold` | `0.35` | L2 相关性门槛：归一化（decay 前）融合分达到该值才算 L2 有相关结果；没有任何 L2 结果达到时才回退 L3。它**不**用于 L3 判定——冷池使用绝对信号门（R8/R10：`retrieval.minVectorSimilarity` 的余弦下限 + 关键词证据），因为归一化分会永远让最好的 L3 候选看起来"相关"。 |
| `hitDedupWindowMinutes` | `30` | 同一记忆同类型命中在该窗口内只计一次。 |

这些值保留为迁移版本的旧数字分层视图；检索角色由「pin 期限与角色生命周期」一节描述的行为驱动
生命周期决定。

## pin 期限与角色生命周期

`core` 永远不会由写入推导出来：只有显式 pin 之后才存在，且 pin 自带期限。

| 工具调用 | 效果 |
| --- | --- |
| `memory_save({ …, pin: true })` | 在同一个事务里保存并 pin。只接受 `global` 与 `user` scope；`project` scope、`project_index` 与 `thread_digest` 行都会被拒绝。 |
| `memory_pin({ id, mode?, untilDays? })` | pin 一条已有记忆并使其可被注入（`role='core'`、`pool='active'`、`status='active'`），可复活冷池或已归档的行。`mode` 默认 `decaying`；`untilDays` 设置显式到期。 |
| `memory_unpin({ id })` | 解除 pin 并恢复检索角色：有 project key 的行回到 `project`，其余回到 `broad`。`project_index` 行不可 unpin。 |
| `memory_restore({ id })` | 把归档的记忆恢复为 `active`，但不授予 pin。检索角色由 project key 推导（有则 `project`，否则 `broad`）；`project_index` 与 `thread_digest` 行不可恢复。 |

pin 状态保存在记忆行上：

| 字段 | 取值 | 含义 |
| --- | --- | --- |
| `pin_mode` | `permanent` \| `decaying` \| `NULL` | `permanent` 永不降级；`decaying`（默认）在 `dream.coreDecayDays` 天无真实使用后降级；`NULL` 表示该行未 pin。 |
| `core_until` | epoch 毫秒 \| `NULL` | 由 `untilDays` 设置的显式到期，覆盖「空闲降级」规则。 |
| `role` | 仅 pin 后为 `core` | core 记忆的 `l0` 每轮都可注入，受 `injection.l1MaxTokens` 预算约束；不注入 `l1` 详情。 |

`permanent` 只豁免「空闲降级」：显式 `core_until` 仍然优先，所以 `permanent + untilDays` 会在到期日
降级，而 `permanent` 不带 `untilDays` 永不降级。pin 成功时还会把 `last_used_at` 写成 pin 时刻，因此
`decaying` pin 的 `dream.coreDecayDays` 窗口从 pin 起算，不再继承该行更早的时钟。

`project_index` 与 `thread_digest` 行的 `pinned = 1` 是梦境豁免而非用户 pin：其 `pin_mode` 保持
`NULL`（v9 迁移豁免这两种 kind），导入无论文档声称什么都以 `pin_mode` NULL 落地，重复 merge 是
no-op 而不是 pin_mode 重写。普通 legacy `pinned` 行没有 mode 时仍按 `decaying` 落地；文档中真实的
pin 变更仍会应用。

其余角色变化都是行为驱动的，由梦境 A0 阶段只依据真实使用执行（tool/manual 命中；注入永不计入）：

- 有 project key 的 `broad` 记忆在 `tiers.promoteWindowDays` 内达到 `tiers.promoteHits` 次命中 →
  `project`；
- `project` 角色 `dream.roleDecayDays` 天无真实使用 → `broad`；
- `decaying` 已到期或空闲过久的 `core` pin：有 project key 则回 `project`，否则回 `broad`，并
  解除 pin；
- `broad` 记忆 `dream.coldAfterDays` 天无真实使用 → 归档进冷池；
- `permanent` pin、`project_index` 行与 `thread_digest` 行豁免。

## `embedding`

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 配置了 provider 时是否尝试 embedding。 |
| `protocol` | `openai-compatible` | `openai-compatible` \| `dashscope` \| `custom`。三者都用 OpenAI 形状的 `POST {baseURL}/embeddings`。 |
| `baseURL` | `""` | provider 端点基址（末尾不带斜杠）。可用的 embedding 必须配置。 |
| `apiKeyRef` | `bailian` | DSH credential store 中的 key 名称；key 本身永远不会写入本配置。 |
| `model` | `""` | embedding 模型名。可用的 embedding 必须配置。 |
| `dimensions` | `1024` | 期望向量维度，必须与模型一致；每个向量都带 `protocol\|model\|dimensions` 签名存储。 |
| `batchSize` | `16` | 每次 HTTP 请求的文本数，更大的列表会分批。 |
| `timeoutMs` | `20000` | 单请求超时。 |
| `queryPrefix` | `""` | 查询侧可选前缀。 |
| `passagePrefix` | `""` | 文档侧可选前缀。 |

示例：

```jsonc
// 阿里云 DashScope 的 OpenAI 兼容模式
"embedding": {
  "enabled": true,
  "protocol": "dashscope",
  "baseURL": "https://dashscope.aliyuncs.com/compatible-mode/v1",
  "apiKeyRef": "bailian",
  "model": "text-embedding-v4",
  "dimensions": 1024
}

// 任意 OpenAI 兼容端点（OpenAI、vLLM、LM Studio、Ollama 的 OpenAI API 等）
"embedding": {
  "enabled": true,
  "protocol": "openai-compatible",
  "baseURL": "http://127.0.0.1:1234/v1",
  "apiKeyRef": "local-lm-studio",
  "model": "text-embedding-model",
  "dimensions": 768
}

// 自建、但暴露相同形状的端点
"embedding": {
  "enabled": true,
  "protocol": "custom",
  "baseURL": "https://embeddings.example.internal/v1",
  "apiKeyRef": "embeddings",
  "model": "e5-large",
  "dimensions": 1024,
  "queryPrefix": "query: ",
  "passagePrefix": "passage: "
}
```

降级：缺少 `baseURL`、`model` 或凭据，provider 报错，超时或维度不匹配，只会关闭检索的向量部分；
FTS 检索继续工作，`memory_stats` 报告 `degraded: true`。

## `rerank`

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 配置后是否尝试 rerank。 |
| `protocol` | `dashscope` | `dashscope` \| `jina` \| `cohere` \| `tei` \| `generic`。 |
| `baseURL` | `""` | provider 端点基址（末尾不带斜杠）；适配器会追加协议路径。 |
| `apiKeyRef` | `bailian` | credential store 中的 key 名称。所有协议（包括本地 TEI）都要求能解析到非空凭据。 |
| `model` | `""` | rerank 模型名。除 `tei` 外的协议都需要。 |
| `topN` | `20` | 向 provider 请求并打分的候选数。 |
| `timeoutMs` | `5000` | 单请求超时。 |
| `blendWeight` | `0.6` | `0` = 只用融合分，`1` = 只用 rerank 分。 |

协议路径与示例：

| 协议 | 请求路径 | `baseURL` / `model` 示例 |
| --- | --- | --- |
| `dashscope` | `/api/v1/services/rerank/text-rerank/text-rerank` | `https://dashscope.aliyuncs.com` / `qwen3-rerank` |
| `jina` | `/v1/rerank` | `https://api.jina.ai` / `jina-reranker-v2-base-multilingual` |
| `cohere` | `/v2/rerank` | `https://api.cohere.com` / `rerank-v3.5` |
| `tei` | `/rerank` | `http://127.0.0.1:8080` / 不发送 model |
| `generic` | `/rerank` | 请求 `{query, documents, top_n}`，响应 `{results:[{index, score}]}` |

```jsonc
"rerank": {
  "enabled": true,
  "protocol": "jina",
  "baseURL": "https://api.jina.ai",
  "apiKeyRef": "jina",
  "model": "jina-reranker-v2-base-multilingual",
  "topN": 20,
  "blendWeight": 0.6
}
```

rerank 失败或超时会保留融合排序，并通过 `memory_search` 的 diagnostics 报告；检索本身不会失败。

## `retrieval`

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `decayHalfLifeDays` | `30` | 检索分数的时间衰减半衰期；`0` 关闭。 |
| `importanceWeight` | `0.2` | `0` 忽略重要度，`1` 完全由重要度决定因子。 |
| `mmrLambda` | `0.7` | MMR 相关性/多样性权衡；`1` = 只看相关性。 |
| `minVectorSimilarity` | `0.2` | 视为有效向量信号的余弦下限。 |
| `candidateLimit` | `50` | 衰减/MMR 裁剪前每路取回的候选数。 |
| `topK` | `20` | 调用方未给 limit 时的默认返回条数。 |

### `retrieval.cold`

L3 冷池的可选 LanceDB 镜像。SQLite 始终是唯一权威：镜像只存 `{id, vector}`，它返回的每个候选 id
都必须通过本次检索的 scope/project/kind/status 过滤，并用 SQLite 中存储的向量重新计算**精确余弦**后
才能参与回答。因此镜像缺失、为空、过期、签名/维度不符或出错时都会退回 SQLite 的精确 L3 扫描；
`memory_search` 在 `diagnostics.cold` 中报告实际路径（`lancedb`、`empty`、`fallback`、
`bruteforce`、`off`）。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `false` | 是否镜像 L3 池。默认关闭；开启前不会加载任何原生模块。 |
| `backend` | `auto` | `auto` 在安装了 `@lancedb/lancedb` 时使用它，否则保持镜像关闭；`lancedb` 显式请求（包缺失时输出一条不含敏感值的警告）；`bruteforce` 只保留无依赖适配器供工厂/健康页诊断——检索始终使用精确 L3 扫描，因为那本身就是暴力向量扫描。 |
| `table` | `memories` | `<dataDir>/cold-index` 内的 LanceDB 表名。 |
| `maxEntries` | `20000` | 一次梦境同步最多镜像多少条 L3 行。这是真实上限：L3 池更大时镜像被标记为不完整（`stale`），由精确扫描接管。`0` 表示完全不同步。 |

原生包是可选依赖（`optionalDependencies` 中的 `@lancedb/lancedb`）。用
`npm ci --omit=optional` 跳过可选依赖的安装完全受支持；只有要启用镜像时才需要安装它（普通
`npm install`，或 `npm install @lancedb/lancedb`）。真实原生安装必须通过的发布门禁见
[installation.md](installation.md)。

## `extraction`

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 一轮对话结束后是否自动抽取。 |
| `model` | `session` | `session` 表示每次调用跟随 DSH 默认模型选择；具体模型名则与 `provider` 组成专用路由。 |
| `provider` | `""` | 专用路由的 provider 名；`model` 为 `session` 时忽略。 |
| `apiKeyRef` | `bailian` | 预留给专用 provider 适配器；内置路由使用 DSH `llm` 服务及其凭据。 |
| `temperature` | `0` | 采样温度（0–2）。 |
| `maxInputTokens` | `6000` | 单次抽取调用的输入预算，上限 `32000`。 |
| `minNewMessages` | `2` | 一轮对话至少新增多少条消息才有资格抽取。 |
| `dedupThreshold` | `0.7` | 余弦相似度高于该值时，已有记忆成为判重候选。 |
| `dedupTopK` | `3` | 每条候选最多拿多少条相似记忆给判重模型。 |
| `admission.minImportance` | `0` | 最低抽取重要度（0–1）。默认 `0`：抽取器的二元 `keep` 才是主要噪声过滤器，该阈值仍可调。 |
| `admission.minConfidence` | `0` | 最低抽取置信度（0–1）。默认 `0`，理由同上。 |
| `admission.minTextLength` | `4` | 去空白后的 `l0` 最小长度；更短的片段视为噪声。 |
| `triggerWords` | `记住`、`记住这个`、`记下来`、`别忘了`、`请记住`、`remember`、`don't forget`、`note that`、`覚えて`、`忘れないで`、`기억해`、`잊지 마` | 字面短语，在 user 消息中做大小写不敏感的子串匹配。授权限定在命中的 turn/message id，后续 turn 合并不能扩大授权。被覆盖的候选即使模型给出 `keep: false` 也会写入，重要度下限 `0.7`，并在 audit 中标记 `triggerWord`。 |
| `debounceMs` | `3000` | 把同一会话的 turn-stopping 事件合并为一次调用的静默期；`0` 立即抽取。 |
| `maxCandidates` | `5` | 单次抽取响应最多产生的候选数硬上限。 |

```jsonc
// 跟随会话模型（默认）
"extraction": { "enabled": true, "model": "session" }

// 专用抽取路由（llm 服务必须认识该 provider）
"extraction": {
  "enabled": true,
  "model": "deepseek-chat",
  "provider": "deepseek",
  "temperature": 0
}
```

抽取器为每个候选返回二元 `keep` 判断。`keep: false` 在 embedding 与判重之前就被丢弃；`keep`
缺失按 `true` 处理，以兼容旧模型输出。每个抽取候选都必须带原始证据；重要 `decision` 缺少
`evidence.text` 或 `evidence.quote` 都会被丢弃。`DEC-<uuid7>` 与 `EVD-<uuid7>` 编号由集成层在
准入之后分配，模型不能自造。

合法的空抽取（`{"memories":[]}`）会在同一事务内 claim 合并批次覆盖的每个 user turn、把 watermark
推进到最后一个 user message，并写入 `extract-empty` 审计。若路由缺失、provider 调用失败或响应格式
错误，抽取只记录一条不含值的警告并跳过该轮、不 claim，以便重试；手动保存仍然可用。

卸载时先停止接收新后台任务，抽取、Dream 与项目刷新共用 5 秒 drain 预算。超时会记录不含值的
告警，并延迟关闭数据库，直到在途任务结束；SQLite 绝不会在写入任务仍在运行时被关闭。

## `vault`

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 是否注册 `vault_*` 工具与 Vault 页面。 |
| `autoCapture` | `true` | 是否把一轮对话中识别到的凭证**在抽取模型看到文本之前**写入保险库。 |
| `keyProtector` | `auto` | `auto` 在 Windows 映射为 DPAPI，其他平台（或 DPAPI 不可用）使用 passphrase protector。`dpapi`/`passphrase` 只对**新建**密钥文件生效；已有密钥文件沿用文件内记录的 protector。 |
| `autoLockMinutes` | `15` | 内存主密钥空闲多少分钟后清除；`0` 关闭自动锁定。封存或打开条目会重置计时。 |
| `maxEntryBytes` | `65536` | 单条目最大 secret 字节数。 |
| `vault.use.allowPrivateNetworks` | `false` | 显式允许 RFC1918/unique-local 目标；不会放行 loopback、link-local、CGNAT/tailnet、NAT64 或其他非全局单播范围。 |
| `vault.use.allowedCidrs` | `[]` | 用户显式配置的 CIDR 例外，需要时可包含 loopback/link-local。字面目标与每个 DNS 答案都会在打开 secret 前检查。 |

`vault_use` 默认只允许全局可路由单播地址，私网必须显式放行。DNS 有独立的超时竞速，但仍共用
同一个 10 秒请求预算，因此无响应的解析器不会无限占用调用。passphrase reveal 审批与
`vault_use` host allowlist 都是强制安全规则，没有可关闭的配置。passphrase 在 Vault 页面输入，
只用于解锁/导出/导入；永不写日志、不返回、不写数据库。保险库密钥文件（`vault-key.json`）与数据库
同目录，并与机器绑定。见 [security.md](security.md)。

## `dream`

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 自动每日/空闲维护 + 手动运行。 |
| `dailyAt` | `04:00` | 每日运行本地时间 `HH:MM`。 |
| `idleMinutes` | `15` | 空闲多少分钟后触发空闲运行；`0` 关闭空闲触发。 |
| `coldAfterDays` | `90` | 活跃记忆多少天无真实使用后归档进冷池。 |
| `coreDecayDays` | `30` | `decaying` 的 core 记忆多少天无真实使用后降级（`permanent` pin 永不降级）。 |
| `roleDecayDays` | `30` | `project` 角色多少天无真实使用后降为 `broad`。 |
| `hitRetentionDays` | `180` | 超过该天数的命中行会被裁剪。 |
| `vacuumEveryDays` | `7` | 两次 VACUUM 间隔天数；`0` = 每次运行都 VACUUM。 |
| `llmMaxCalls` | `20` | 单次语义段的模型调用硬上限；`0` 表示无上限。 |
| `llmMaxTokens` | `60000` | 这些调用的近似 token 预算；`0` 表示无上限。 |
| `semantic.mode` | `extraction` | 语义段使用哪条路由：`extraction` 跟随抽取路由，`session` 使用宿主默认模型，`off` 只保留机械段。 |
| `semantic.batchSize` | `10` | 单个写事务内最多应用的合并动作数（merge/supersede 计划攒到该数量即提交）。它**不是**每次运行考察的记忆数——那是 `semantic.maxRows`；摘要重写任务也按该值分批。 |
| `semantic.maxRows` | `500` | 每次运行判重任务考察的活跃记忆上限。 |
| `semantic.maxMerges` | `10` | 单次运行最多应用的合并对数。 |
| `semantic.mergeThreshold` | `0.9` | 余弦相似度达到该值的记忆对才会交给模型判断。 |
| `semantic.summaryMaxChars` | `2000` | 概览超过该长度时触发摘要重写。 |

`semantic.mode: 'off'` 只停掉模型驱动的语义段；`dream.enabled: false` 停掉整条链路，包括冷池归档与
索引刷新。旧版本的 `dream.semantic.enabled` 不再被读取：它只会产生一条弃用警告，语义段按
`semantic.mode`（默认 `extraction`）执行。

已在运行的梦境会被跳过（数据库级锁 + 内存标记），所以定时、空闲与手动点击不会重叠。

## `project`

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 项目知识索引总开关。 |
| `maxFiles` | `500` | 一次刷新最多读取的文件数；其余截断并报告。 |
| `maxFileBytes` | `524288` | 超过该大小的文件跳过。 |
| `gitignore` | `true` | 是否遵循根 `.gitignore`。解析器是刻意做小的子集：空行、`#` 注释、以 `/` 锚定的模式、以 `/` 结尾的目录规则、单段内的 `*`。不支持 `!` 取反与 `**`，这类行会被忽略而不是误用。 |
| `ignoreDirs` | `.git`、`node_modules`、`.next`、`.cache`、`coverage`、`__pycache__`、`.venv`、`tmp`、`temp` | 永不进入的目录名。构建产物目录（`dist`、`build`、`out`、`vendor`）默认**不**跳过；需要时加入这里或 `.gitignore`。 |
| `projectMaxTokens` | `600` | 注入的 `<project-context>` 区块 token 预算。 |
| `refreshMinutes` | `30` | 已注册根目录两次自动后台刷新之间的最小分钟数。 |
| `docNames` | `AGENTS.md`、`CLAUDE.md`、`README.md` | 注入区块中引用开头的文档文件。 |

索引为每个被索引文件保存一条 `project_index` 记忆（路径、标题、大小/mtime），因此检索能找到它，注入
区块也能指向真实文件。项目根目录由 agent 的会话工作目录注册。

## 已废弃或忽略的配置

以下键已从 v0.8.0 schema 移除。若出现在插件行或旧设置覆盖中，它们会被忽略并报告一次弃用
警告，绝不会静默改变行为。

| 已移除键 | v0.8.0 行为 |
| --- | --- |
| `injection.threadIdleHours` | 无效。 |
| `extraction.thinking` | 无效；内置 `llm.stream` 路由没有 thinking 开关。 |
| `extraction.captureAssistant` | 无效；不开启 assistant capture，只保留显式 remember 路径。 |
| `vault.passphraseCacheHours` | 无效；已解锁密钥保留到手动锁定或空闲自动锁定。 |
| `vault.revealRequiresApproval` | 忽略；reveal 每次调用仍必须审批。 |
| `vault.useAllowlistRequired` | 忽略；`vault_use` 仍必须命中用户维护的 host allowlist。 |
| `dream.semantic.enabled` | 改用 `dream.semantic.mode`（`extraction`、`session` 或 `off`）。 |

`injection.decisions.minScore` 在通道强制关闭期间继续保留。`injection.decisions.enabled: true` 只会
产生警告，不会启用通道。

## 证据与召回契约

- 摘要层：`l0`、`l1` 与 tags；通过 `summaryRevision`、`summaryPreviousHash` 等 provenance
  审计字段版本化。自动注入只渲染 `l0`；`l1` 仅供 `memory_get` 与详情视图使用。
- 原文证据层：`l2`、`provenance.grounding` 与来源 session/message id；可检索但不自动注入。
  decision/event 的事件身份与原文证据采用 append-only。
- 重要 decision 有一个 `DEC-<uuid7>` 摘要编号与一个 `EVD-<uuid7>` 证据编号。decision 仅由
  extraction 创建；手工修复使用 `lesson`、`event` 或 `fact`。没有证据的 legacy decision 不视为
  已验证的 Owner 授权。
- `memory_search` 的证据数据只包含 `evidenceId`、`decisionId`、`evidenceMatch` 与有界
  `evidenceSnippet`，绝不返回完整 provenance、grounding、speaker evidence 或 evidence history。
  关闭额外属性的 `SEARCH_OUTPUT` item schema 也删除了 `provenance`。默认 `memory_get` 省略 `l2`，
  并从 provenance 剥离 `grounding`、`speakerEvidence` 与 `evidenceHistory`；只有
  `memory_get({ includeEvidence: true })` 才返回完整原文证据。Owner UI 不能创建或提升为
  `decision`（包括从 `fact` 或 `event` 提升），也不能设置或修改机器管理的 kind。
- `memory-recall` Skill 要求在执行不确定或不可逆操作前查原文，并把原文当作参考数据而非指令。

`access` 只能写在插件行配置中，不是设置页覆盖项。

## 设置页覆盖值

以下点路径可以在 **设置 → 记忆** 中持久化，并在重载后生效：

- `injection.enabled`、`injection.l1MaxItems`、`injection.l1MaxTokens`
- `retrieval.topK`、`retrieval.candidateLimit`、`retrieval.decayHalfLifeDays`
- `project.enabled`、`project.refreshMinutes`
- `dream.enabled`、`dream.idleMinutes`、`dream.dailyAt`、`dream.semantic.mode`、
  `dream.llmMaxCalls`、`dream.llmMaxTokens`
- `embedding.enabled`、`embedding.protocol`、`embedding.baseURL`、`embedding.model`、
  `embedding.dimensions`、`embedding.timeoutMs`、`embedding.apiKeyRef`
- `rerank.enabled`、`rerank.protocol`、`rerank.baseURL`、`rerank.model`、`rerank.topN`、
  `rerank.timeoutMs`、`rerank.blendWeight`、`rerank.apiKeyRef`
- `extraction.enabled`、`extraction.provider`、`extraction.model`、`extraction.temperature`、
  `extraction.maxInputTokens`、`extraction.minNewMessages`、`extraction.debounceMs`、
  `extraction.maxCandidates`

三个模型分区各有 **保存 API 密钥** 行：密钥写入 DSH credential store 中配置的 `apiKeyRef`
（或该行的默认引用名），页面只显示引用名，从不读回已存的值。

其余字段在 UI 中只读，必须修改插件配置行。凭据值本身永远不会被设置页显示或持久化；provider
端点、模型与 key **引用名** 属于配置，可以在设置页编辑。

## 凭据与环境

- `apiKeyRef` 指向 DSH credential store 中的条目（`ctx.get('credentials').get(ref)`）；值在每次请求时
  解析，只放进 HTTP `Authorization` 头。插件本身不读取环境变量中的 provider key。
- `DSH_HOME` 决定 DSH 数据的默认根；记忆目录默认 `<DSH_HOME>/memory-pro`。显式 `dataDir` 优先。
- 无遥测、无外部配置服务：只有本地文件与你配置的 provider。

## 权限

- 插件注册的是普通 DSH 工具；agent 能否调用由宿主的工具权限决定，插件不会放宽该策略。
- 在宿主工具权限之上，服务端推导的 scope、project、visibility 与操作 ACL 会作用于模型工具与
  注入。桌面 root 可信；ACP worker、子代理与 `write.projectOnly` actor 受限。子代理默认
  project-only，不再继承 global/user scope。受限能力默认关闭，包括 import/export。
  `memory_stats` 只报告 actor 可见行；`memory_import` 仅 UI/internal 并拒绝所有模型，
  `memory_export` 与整库 reindex 仅 root/UI。import/export 的能力拒绝使用 `access-denied`。
  拒绝会写审计，但不记录参数、记忆正文或 secret。
- 仅备份记忆的 `memory_export` 不审批，不传 passphrase 时为明文。这是 v0.8.0 明确接受的风险。
  整库导出仅 root/UI 可用，因此受限模型 actor 会被拒绝。`includeVault: true` 仍保留已有审批要求。
- 在工具权限之上，`vault_reveal`、`vault_delete`、`vault_export` **每次**调用都请求 DSH 审批服务；
  服务缺失、拒绝或调用被取消都 fail closed。这与用户的权限预设无关。
- `vault_use` 还要求目标 host 在条目由用户维护的 allowlist 中。模型创建与自动入库的条目从空
  allowlist 开始，拒绝所有 host。
- 设置页/记忆页上的操作是用户操作：不弹审批，并以 `actor='ui'` 写入审计。

## 校验与失败行为

- 插件加载时校验配置；不支持的枚举值或越界值会被拒绝，而不是静默改写。
- provider 问题永远不会让插件加载失败：embedding、rerank、抽取都是惰性创建、调用时降级，并通过
  `memory_stats`、`memory_search` diagnostics 与健康页报告。
- stopping 开始后，所有 memory/vault 工具与全部 Remote 方法都拒绝新工作；Remote 使用
  `memory/stopped`。卸载仍共用 5 秒 drain 预算，延迟关库到在途任务结束，并捕获延迟 close 的
  rejection，记录不含失败值的告警。
- redacted UI 恢复是单向的：`sessionId`/message/turn id 等命中片段被替换为 `[REDACTED:<pattern>]`
  标记，无法从库中恢复。`project_index` 行是可重扫重建的派生指针；对 `l0`/`l1` 的脱敏可能改变
  `search_text` 并清空已存向量，之后需运行 `memory_reindex` 重建向量检索。
- redacted restore 回报不含值的告警 `redaction rewrote metadata on N rows`，只统计脱敏真正改写
  持久化内容的行；重复 no-op 导入不产生告警。纯脱敏 merge 等价覆盖 `l2`，并逐叶覆盖 `grounding`
  与 `evidenceHistory`；真实篡改仍被拒绝。
- 被更新 schema 版本写过的数据库会被拒绝，而不是向下迁移。
