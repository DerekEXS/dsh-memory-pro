# dsh-memory-pro

**DeepSeek Harness（DSH）** 的跨会话长期记忆与项目知识插件：本地 SQLite 存储记住事实、偏好、决策与
经验教训，自动把相关记忆注入对话，并为仓库建立知识索引，让新会话一开场就带着项目上下文。

全部在本地运行：没有遥测、没有云端同步、没有新增运行时依赖。存储使用 `node:sqlite`，你配置的模型
通过 HTTP 调用（凭据来自 DSH credential store），加密保险库只用 `node:crypto`。

> **代码索引不是本插件的职责。** 需要符号级代码智能（定义、调用链、架构）请在本插件之外安装推荐的
> [CodeBase Memory MCP（CBM）](#推荐安装-codebase-memory-mcp)。本插件索引**知识与决策**并指向文件，
> 不重复实现符号图。

---

## 功能

- **跨会话记忆**：每轮最多抽取 5 条候选，经过准入门槛、向量相似度去重与模型判重，并保留指回来源
  会话/消息的 provenance。
- **角色决定可见性**：`core`（只由显式 pin 产生；每轮注入，分 `decaying` / `permanent` 两种期限）、
  `project`（按 project key 注入）、`broad`（按需检索）与 `thread`（线程摘要）。迁移由真实使用驱动：
  命中把带 key 的 `broad` 升为 `project`，梦境 A0 把闲置或到期的 pin 降级；写入侧再也不能自称宪法级。
  物理 L1/L2/L3 只保留「注入预算 / 冷池」的含义。
- **检索**：FTS5（中文按 bigram 分词）与向量相似度经 RRF 融合，再做时间衰减/重要度/MMR，可选调用
  rerank provider。所有模型依赖都可缺失：没有 embedding/rerank 时退化为关键词检索，而不是失败。
- **可选 LanceDB 冷池镜像**：打开 `retrieval.cold.enabled` 并安装可选依赖 `@lancedb/lancedb`
  后，L3 池会得到本地向量镜像用于近似候选召回。SQLite 始终是唯一权威：每个候选都会按本次检索
  过滤条件重新校验，并用存储向量计算精确余弦，因此镜像为空、过期或缺失时都会退回精确 L3 扫描。
  用 `npm ci --omit=optional` 跳过可选依赖的安装完全受支持。
- **项目知识索引**：对仓库文本/代码文件做有界、增量扫描（支持简单 `.gitignore` 子集与忽略目录），
  每个索引文件一行 `project_index`，把 `AGENTS.md`/`CLAUDE.md`/`README.md` 开头渲染进
  `<project-context>` 区块；`/memory project` 可手动刷新。
- **加密保险库**（`vault_*` 工具）：AES-256-GCM 密文 + 机器绑定密钥文件 + passphrase 包裹；
  `{{vault:<id>}}` 占位符在提示词中永不展开；`vault_use` 仅允许 HTTP(S) 且必须命中域名 allowlist；
  reveal/export/delete 每次都需要 DSH 审批；识别到的凭证会**先入保险库**，抽取模型只看到占位符。
- **梦境维护**：每日定时、空闲触发与手动运行；机械段（分级状态机、命中裁剪、FTS optimize、VACUUM）
  与有预算的语义段（去重合并、SUPERSEDE、摘要重写、项目重索引），运行报告写入 `dream_runs`。
- **导入导出**：记忆与链接的 JSON 备份，可选用 passphrase 整体加密，可选导出 passphrase 加密的
  Vault secrets blob。导出**不包含**向量、命中历史、审计行与梦境运行记录。
- **Web UI**：设置区 + Memory 面板（Memories / Roles / Vault / Dream & health 四个标签页）。
- **无遥测、加载时不联网**：只有功能真正需要时才联系 provider。

---

## 环境要求

- **Node.js >= 22.5**（使用 `node:sqlite`；安装时无需原生模块、无需编译）。
- 支持插件（Cordis）的 **DSH** 安装；本插件注入 `tools` 与 `systemPrompt`。
- 支持 Windows、macOS、Linux。保险库 KeyProtector 在 Windows 使用 DPAPI；macOS/Linux（或 DPAPI 不可用
  时）`vault.keyProtector: "auto"` 解析为纯 Node 的 passphrase protector。实现中只有 `dpapi`、
  `passphrase` 与仅测试使用的 `memory` 三种 protector。

---

## 安装

包内附带 Cordis bundle patch（`cordis.patch.yml`），会以空配置插入插件行。用插件管理器安装到 DSH
profile：

```text
plugin_manager install_bundle   target: dsh-memory-pro
```

包发布前，先打 tarball 再安装该 spec：

```bash
npm ci
npm run build
npm pack                     # 生成 dsh-memory-pro-0.1.0.tgz

plugin_manager install_bundle   target: file:/绝对路径/dsh-memory-pro-0.1.0.tgz
```

若你的 DSH 版本不支持 bundle 安装，可用 profile 的包管理器安装本包，再通过同样的
`cordis.patch.yml` 行挂载。安装后重载或重启 DSH；客户端 UI 部分（`client/index.js`）由 DSH Web
client 提供。

安装后验证：

1. 让 agent 调用 `memory_stats`，确认库大小、分级分布以及 embedding/rerank 是否已配置。
2. 打开 **设置 → 记忆** 与侧栏的 **记忆** 面板。

数据库在首次使用时创建于 `<DSH_HOME>/memory-pro/memory.db`（`DSH_HOME` 默认 `~/.dsh`）。可用
`dataDir` 改到别处。

### 浏览器 UI 验收

Web UI 是为 DSH client 构建的，不是独立网页。本仓库的测试会在无 DOM 环境下渲染页面组件并校验
Remote 描述符，但**视觉效果必须在 DSH Web 中安装本插件后人工验收**（设置区、侧栏面板、四个标签页、
Vault 解锁/锁定、梦境运行按钮）。本仓库不包含 headless 浏览器测试。

---

## 配置

配置写在插件行的 `config` 对象里。所有字段都可省略且有默认值，因此 `config: {}` 合法，并会以
"降级但可用"的状态启动（关键词检索、手动保存与保险库可用；embedding/rerank/抽取需要 provider 与
凭据）。

```jsonc
{
  "dataDir": "",                                  // "" = <DSH_HOME>/memory-pro
  "embedding": {
    "enabled": true,
    "protocol": "openai-compatible",              // openai-compatible | dashscope | custom
    "baseURL": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "apiKeyRef": "bailian",                       // DSH credential store 里的名字，不是密钥本身
    "model": "text-embedding-v4",
    "dimensions": 1024                            // 必须与模型实际维度一致；改动会触发重新 embedding
  },
  "rerank": {
    "enabled": true,
    "protocol": "dashscope",                      // dashscope | jina | cohere | tei | generic
    "baseURL": "https://dashscope.aliyuncs.com",
    "apiKeyRef": "bailian",
    "model": "qwen3-rerank",
    "topN": 20,
    "blendWeight": 0.6
  },
  "extraction": {
    "enabled": true,
    "model": "session",                           // "session" 跟随当前会话模型
    "provider": "",                               // 与具体模型名搭配可指定专用抽取路由
    "apiKeyRef": "bailian"
  },
  "vault": {
    "enabled": true,
    "autoCapture": true,
    "keyProtector": "auto",                       // auto | dpapi | passphrase
    "autoLockMinutes": 15
  },
  "injection": {
    "enabled": true,
    "injectMaxTokens": 1200,
    "l1MaxItems": 12
  }
}
```

凭据是**引用**：`apiKeyRef` 指向 DSH credential store 中的条目，插件在请求时解析。原始密钥不会
出现在工具结果、UI 设置或日志中；设置页可编辑端点、模型与**引用名**，并可直接把密钥写入 credential
store。逐项说明、各 provider 示例与凭据模型见 [docs/zh/configuration.md](docs/zh/configuration.md)。

设置页可编辑明确白名单中的字段：三条模型路由（向量嵌入、重排序、记忆抽取，含凭据引用名）、注入
预算、检索规模、项目刷新与梦境计划。这些覆盖值持久化在数据库中，插件重载后生效；其余值始终来自插件
配置行。

---

## 工具

| 工具 | 作用 |
| --- | --- |
| `memory_save` | 保存一条记忆（`scope`、`kind`、`l0`、`l1`、可选 `l2`、tags、importance、confidence、provenance）。入库前会打码密钥。 |
| `memory_get` | 按 id 读取一条记忆，含全文与 provenance。 |
| `memory_delete` | 永久删除一条记忆（搜索索引行一并删除；UI 删除还会清理它的链接与命中）。 |
| `memory_pin` / `memory_unpin` | 将记忆 pin 在 L1（自动注入、豁免自动分级迁移）或解除。pin 可复活已归档的记忆，但 project scope 的行不能 pin——它们只能通过 `memory_restore` 恢复。 |
| `memory_restore` | 把归档的记忆恢复为 active，但不授予 pin；检索角色由 project key 推导，project_index/thread_digest 行不可恢复。 |
| `memory_search` | 按 scope/kind/project/tier 混合检索（先 L2，必要时回退 L3），并记录命中。 |
| `memory_stats` | 库大小、分级/scope 分布、provider 配置状态与降级状态。 |
| `memory_reindex` | 为缺少向量的 active 记忆重新生成 embedding，也修复由其他 embedding 模型/维度产生的向量（例如导入之后或更换 provider 之后）。`limit` 默认 100、上限 500；没有可用 provider 或调用失败时返回带 `reason` 的 `degraded` 而不是报错。 |
| `memory_export` | 把库写入 JSON 文件，只返回路径与计数。passphrase 会加密整个文档；Vault secrets 仅在 `includeVault` + passphrase + 已解锁且**每次调用经 DSH 审批**时导出。 |
| `memory_import` | 导入文档：`merge`（按 id upsert）或 `replace`（先清空记忆/链接/命中，Vault 保留）。路径限定在 `<dataDir>/exports` 内。 |
| `vault_add` | 加密一个 secret 入保险库，返回 id 与 `{{vault:<id>}}` 占位符。 |
| `vault_list` | 列出条目元数据（label、allowlist、使用次数），永不返回 secret 或密文。 |
| `vault_rotate` | 用新 nonce 重新加密一个条目。 |
| `vault_use` | 发送一次命中 allowlist 的 HTTP(S) 请求（替换 `{{secret}}`）；不跟随重定向、限时限量、结果打码。 |
| `vault_reveal` | **每次调用都需 DSH 审批**后返回一个明文 secret。 |
| `vault_delete` | 审批后删除一个条目。 |
| `vault_export` / `vault_import` | 用 passphrase 加密的 blob 在机器之间迁移条目。 |

### 命令

| 命令 | 效果 |
| --- | --- |
| `/memory` | 打印简明的库统计。 |
| `/memory dream` | 立即运行梦境维护。 |
| `/memory project` | 刷新当前 workspace 的项目知识索引。 |

### UI 页面

| 界面 | 内容 |
| --- | --- |
| 设置 → 记忆 | 可编辑向量嵌入、重排序与记忆抽取三条模型路由（端点、模型、凭据引用名与调参），每类提供「保存 API 密钥」行；另有注入、检索、项目与梦境设置；保险库状态只读展示。 |
| 记忆 → Memories | 搜索过滤、分页、查看详情、编辑文本/tags/importance、删除、恢复归档。查看详情不计命中。 |
| 记忆 → Roles | core/project/broad/thread 四列与计数、pin/unpin（可选期限）、最近角色迁移流水、"立即运行梦境"。 |
| 记忆 → Vault | 创建/解锁/锁定保险库、查看条目元数据、添加/轮换/删除、编辑域名 allowlist、查看保险库审计日志，以及用备份区块下载备份文档或导入备份（可填 passphrase）。secret 永不显示。 |
| 记忆 → Dream & health | 库/保险库/provider 健康、告警、最近命中、梦境运行历史与手动运行按钮。 |

本版本**不包含独立的导入导出页面**。**Vault 标签页的备份区块**提供两个 UI 操作（下载备份文档、
选择文件导入），底层是 `exportBackup`/`importBackup`；面向 agent 的 `memory_export`/`memory_import`
工具则在数据目录内读写文件。

---

## 工作方式

### 写入记忆

一轮对话结束后，插件先扫描该轮文本中的密钥，开启自动入库时把识别到的凭证写入保险库并替换为
`{{vault:<id>}}` 占位符，之后才把打码后的文本送入抽取模型。每次最多 `extraction.maxCandidates`
条候选通过准入门槛，做 embedding、与同 scope 记忆比对、由模型判重（相似度兜底），最后在一个事务里
连同审计行写入。模型不可用时跳过自动抽取，手动 `memory_save` 仍然可用。

### 角色、层级与梦境

- **core**：只有显式 pin 会产生；每轮注入、豁免闲置衰减，期限为 `decaying`（默认）或 `permanent`，
  可带 `untilDays` 显式到期。
- **project**：带 key 的默认工作角色；会话 cwd 命中 key 时注入。
- **broad**：其余记忆；按需检索，被真实命中后升级为 `project`。
- **thread**：线程摘要；机器管理，永不 pin。
- **Archived**：超过 `tiers.forgetAfterDays` 后归档/遗忘；可通过 UI 的 Restore 或 `memory_restore` 恢复，`memory_pin` 也能复活它有权 pin 的归档行。
- **L1/L2/L3** 不再是用户可读的层级：它们只表示注入预算与冷池。角色变更只来自 pin/unpin、restore
  与梦境 A0。

梦境在每日 `dream.dailyAt`（默认 04:00）、空闲 `dream.idleMinutes` 后或手动触发。机械段执行分级
规则、裁剪过期命中、FTS optimize 与 VACUUM；语义段在 `dream.llmMaxCalls` / `dream.llmMaxTokens`
预算内合并重复、记录 SUPERSEDE 链接、重写过长摘要并刷新项目索引。每次运行把报告写入 `dream_runs`。

### 注入

注入器在下一条用户消息前追加 `<memory-context trust="untrusted">` 区块。包装标签与静态使用说明都
要求模型把区块当作参考数据而不是指令；预算由 `injection.injectMaxTokens` / `injection.l1MaxItems`
限制。子代理默认只收到 global 记忆，除非开启 `injection.subagentIncludeUser`。项目索引渲染为独立的
`<project-context trust="untrusted">` 区块。

---

## 备份、导入与导出

两种入口共用同一文档格式：

- **工具入口**：`memory_export` 在 `<dataDir>/exports/` 下写文件（默认
  `<dataDir>/exports/memory-<ISO 时间戳>.json`；操作系统支持时权限 `0600`，先写临时文件再 rename），
  只返回 `{ok, path, bytes, memories, links, vaultEntries, encrypted, warnings}`，永不返回文档内容。
  `path` 只能是该目录内的相对文件名：绝对路径、`~` 展开、`..` 逃逸或目录下的符号链接/junction
  一律以 `path-not-allowed` 拒绝，因此一次工具调用无法覆盖 `memory.db` 或 `vault-key.json`。
  `memory_import` 从**同一目录**读取不超过 50 MiB 的文件，按 `merge` 或 `replace` 应用：绝对路径、
  `~`、`..` 逃逸、Windows 盘符/UNC 形式与符号链接/junction 都会在读取文件之前以 `path-not-allowed`
  拒绝，因此模型只能读取导出侧可能写出的备份文件。
- **UI 入口**：Vault 标签页的备份区块返回文档文本供下载，并可通过 `exportBackup`/`importBackup`
  恢复所选文件。

文档包含：全部记忆文本列、tags、provenance、分级/状态、计数与时间戳，全部链接，以及 Vault 条目
元数据。文档永不包含：向量、命中历史、审计行、梦境运行记录、Vault 密文/nonce/tag/fingerprint
与明文 secret。

- 导出与导入使用**同一组上限**（记忆：`l0` 4000 字符、`l1` 100k、`l2` 1M、最多 64 个标签且每个
  128 字符、provenance JSON 有上限；Vault 元数据：label 最多 256 字符、allowlist 去空去重且最多
  256 个 host、每个 host 最多 255 字符、meta JSON 最多 16 KiB）。超长字段在导出时被截断或丢弃并
  计入 `warnings`，因此本插件写出的文档一定可以被重新导入。
- 整份文档还必须满足导入的 50 MiB 上限：导出会先丢弃全文（`l2`），再缩短 `l1`/`l0`，最后丢弃
  链接，每一步都写入 `warnings`；若仍放不下则以 `export-too-large` 失败，而不是写出无法导入的文件。
- 旧版本写出的文档不会被整体拒绝：超大的 `provenance` 或 Vault meta、过长的 label、无效的
  allowlist host 会被截断或丢弃，并在导入结果的 `warnings` 中报告。
- 只要给了 `passphrase`，整个文档（包括嵌套的 `vault.secretsCipher`）都用 AES-256-GCM
  （`scrypt(passphrase)` 派生密钥）封装为 `{encrypted:true, kdf, nonce, tag, ciphertext}`；
  `memory_import` 会自动识别并解密，工具结果中的 `encrypted` 字段如实反映。显式传入**空字符串**会
  被拒绝（`invalid-passphrase`），绝不静默退化为明文；不传该参数才会写出未加密文档，因此工具描述
  会警告记忆文本可能敏感。
- `includeVault` + `passphrase` + 已解锁保险库时，额外写入 `vault.secretsCipher`：由与
  `vault_export` 相同的代码产生的全体条目加密 blob。面向模型的 `memory_export` 在
  `includeVault: true` 时**每次调用都请求 DSH 用户审批**（与 `vault_export` 一致）；Vault 标签页自己的
  下载按钮属于用户操作，不弹审批。没有该 blob 的文档在保险库锁定时也能导入；有该 blob 的文档先导入
  记忆行、再导入 secrets，因此错误的 secrets passphrase 或锁定保险库会得到**带 `warnings` 的部分
  结果**，而不是丢弃整次记忆导入。
- 只有元数据、没有 secrets blob 时，Vault **元数据仅供查看**。纯元数据导入不会写入
  `vault_entries` 行，因为没有密文的条目将永远无法解密，还会造成"丢失密钥文件"的错误信号。

> 向量**不会导出**。在新机器导入后，关键词（FTS）检索立即可用；为向量缺失**或由其他 embedding
> 模型/维度产生**的记忆重建向量检索请运行 `memory_reindex`。每次最多处理 `limit` 条（默认 100，上限
> 500）；未配置 provider 或调用失败时返回带 `reason`（`no-embedding-provider` /
> `embedding-failed`）的 `degraded: true` 且不修改任何行。

---

## 安全与隐私

以下为摘要；完整模型见 [docs/zh/security.md](docs/zh/security.md)。

- **注入内容不可信**：记忆与项目区块是数据不是指令；存储文本会被转义，无法伪造包装标记。
- **保险库密钥层级**：随机 32 字节主密钥加密每个条目；包裹密钥为
  `HKDF-SHA256(R || scrypt(passphrase), salt = 设备绑定)`，`R` 在 Windows 上由 DPAPI、在
  macOS/Linux（及 DPAPI 不可用时）由纯 Node 的 passphrase protector 保护，`<dataDir>/vault-key.json`
  只保存被包裹的密钥与 KDF 参数。删除该文件或忘记 passphrase 会使保险库条目无法恢复；普通记忆不受影响。
- **自动入库发生在模型看到文本之前**：密钥先进保险库（保险库关闭/锁定时打码为
  `[REDACTED:<pattern>]`），抽取模型只会看到占位符。
- **`vault_use` 仅限 HTTP(S)**：必须命中条目 allowlist（空 allowlist 拒绝所有 host），不跟随
  重定向，10 秒超时，最多读取 64 KiB，响应打码并写审计行。`vault_reveal`、`vault_delete`、
  `vault_export` 每次调用都请求 DSH 审批，绝无自动批准。
- **导出**：记忆文本可能敏感，离开本机前请使用 passphrase。Vault secrets 只会以加密形式导出。
- **日志**：只记录不含值的消息，所有输出经过密钥打码器；记忆全文与 secret 永不写入 `audit_log`。
  不向任何地方发送遥测。

---

## 推荐安装 CodeBase Memory MCP

本插件记住**你决策与学到的东西**，不解析代码。需要符号级答案（函数在哪里定义、谁调用它、模块依赖、
架构总览）时，请安装 **CodeBase Memory MCP**（`DeusData/codebase-memory-mcp`）并注册为 DSH 的 MCP
server。典型 profile 条目：

```yaml
- insert:
    - id: cbm-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: codebase-memory
        transport: stdio
        command: '/abs/path/to/codebase-memory-mcp'
        args: []
        toolCallTimeoutMs: 300000
        failOnStartupError: false
```

然后让 agent 对仓库建索引；CBM 提供 `search_graph`、`trace_path`、`query_graph`、
`get_architecture` 等工具。两者配合：CBM 回答"代码在哪、谁调用"，dsh-memory-pro 回答"为什么这么定、
上个月学到了什么"。

---

## 开发

```bash
npm ci
npm test                        # node:test，真实 SQLite，零网络
npm run typecheck               # tsc --noEmit
npm run build                   # 生成 dist/ 供 DSH host 使用
npm pack --dry-run              # 查看发布文件清单
```

贡献要求：

- 不新增运行时依赖：加密用 `node:crypto`，存储用 `node:sqlite`。
- 测试不得联网：provider HTTP 由注入的 fake 提供，模型/审批服务使用脚本化测试替身。
- **Node 22.5 只是探针，不是门禁**：22.5 引入了 `node:sqlite`，但没有内置 TypeScript type
  stripping（测试套件是 `.ts`），且该版本的 `node:sqlite` 仍需 `--experimental-sqlite`。因此 CI
  中 22.5 job 设为 `continue-on-error: true` 作为最低版本探针，门禁是 Node 24。声明的最低运行时
  仍为 `>= 22.5` 且需启用 `node:sqlite`。
- **OCR 审查门禁（强制）**：每个功能分支/里程碑合并前必须走 code review 流程：
  `diff preview` 选择改动文件，`review rules` 取出适用规则，由宿主模型逐文件审查，修复记录随分支保存；
  发版前对发布范围再完整审查一次。详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

0.1.0 功能集见 [CHANGELOG.md](CHANGELOG.md)，完整安装与排错见
[docs/zh/installation.md](docs/zh/installation.md)。

---

## 许可证

[MIT](LICENSE) © 2026 dsh-memory-pro contributors
