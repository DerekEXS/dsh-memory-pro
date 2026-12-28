# 安装

本指南把 `dsh-memory-pro` 安装到 DeepSeek Harness（DSH）profile，并验证宿主工具、斜杠命令、Remote
命名空间与 Web UI。

## 1. 环境要求

| 要求 | 说明 |
| --- | --- |
| Node.js >= 22.5 | 插件使用 `node:sqlite`（Node 内置，无需原生编译）。`node --version` 必须是 22.5 或更高。Node 22.5 的 `node:sqlite` 仍需 `--experimental-sqlite`，且该版本没有内置 TypeScript type stripping（本仓库测试为 `.ts`）；CI 把 22.5 作为非阻塞探针（`continue-on-error`），门禁是 Node 24。 |
| DSH 0.4.0-rc.1（或兼容的 0.4.x） | 通过 `engines.dsh: ^0.4.0-rc.1` 声明。宿主必须提供 `tools` 与 `systemPrompt` 服务；UI 部分需要 DSH Web client。 |
| 每个模型 provider 的凭据 | 存在 DSH credential store；插件只保存**引用**（`apiKeyRef`）。 |
| 可选：provider 端点 | 未配置 embedding/rerank/抽取时，插件仍可用关键词保存与检索记忆，自动抽取保持关闭。 |

安装过程**没有 postinstall 脚本、没有必需的原生依赖、不访问网络**。唯一的可选依赖
`@lancedb/lancedb`（L3 冷池向量镜像）声明在 `optionalDependencies` 中：只有
`retrieval.cold.enabled` 打开时才会加载它；使用 `npm ci --omit=optional` 跳过可选依赖，或平台没有
预编译 N-API 二进制时，插件仍会用 SQLite 的精确 L3 扫描正常工作。本仓库 CI 正是用
`npm ci --omit=optional` 验证这条无依赖路径；只有要启用镜像时才需要安装原生依赖（普通
`npm install`，或 `npm install @lancedb/lancedb`）。

支持平台：Windows、macOS、Linux。

## 2. 安装 bundle

包内附带 Cordis bundle patch：

```yaml
# cordis.patch.yml（随包发布）
- insert:
    - id: dsh-memory-pro
      name: dsh-memory-pro
      config: {}
```

用 DSH 插件管理器一行安装，对该 profile 全局生效：

```text
plugin_manager install_bundle   target: https://github.com/DerekEXS/dsh-memory-pro/releases/download/v0.8.1/dsh-memory-pro-0.8.1.tgz
```

npm 包 `dsh-memory-pro` 尚未发布；在此之前上面的 GitHub Release tarball 就是一行安装源。

### 从本地 tarball 安装（离线构建）

```bash
npm ci
npm pack                       # prepack 校验后生成 dsh-memory-pro-0.8.1.tgz
```

```text
plugin_manager install_bundle   target: file:/绝对路径/dsh-memory-pro-0.8.1.tgz
```

`file:` spec 会把 tarball 安装到当前 profile。路径请用绝对路径，且不要放在随后会删除的临时目录里。

### 手动挂载

若 DSH 版本尚不支持 bundle 安装，可用 profile 的包管理器安装本包（例如在 profile 目录执行
`npm install /绝对路径/dsh-memory-pro-0.8.1.tgz`），再把同样的 `insert` 行加入 profile 的
`cordis.patch.yml`。插件 `name` 必须能解析到已安装的包。

安装完成后**重载或重启 DSH**。宿主在加载时注册工具与 Remote 服务；客户端入口在下次页面加载时由
Web client 提供。

## 3. 验证安装

1. **工具**：让 agent 调用 `memory_stats`。新安装应返回 0 条记忆、较小的数据库，以及反映配置的
   `embeddingConfigured` / `rerankConfigured`。
2. **命令**：`/memory` 输出同样的摘要；`/memory dream` 运行维护；`/memory project` 刷新当前
   workspace 索引。
3. **设置**：**设置 → 记忆** 显示版本、data directory、provider 摘要与保险库状态。provider URL、
   key 引用与 secret 按设计不会显示。
4. **记忆面板**：侧栏 **记忆** 打开标签页外壳：Memories、Tiers、Vault、Dream & health。
5. **Remote 命名空间**：可在浏览器控制台确认服务已挂载，但最实用的冒烟测试是 UI 页面：Memories
   标签页能列出数据库中的行。

本仓库不含自动化浏览器测试。升级 DSH 或插件后，请重新人工检查四个标签页、Vault 解锁/锁定与梦境运行
按钮。

## 4. 数据目录

默认库位于 `<DSH_HOME>/memory-pro`；`DSH_HOME` 默认 `~/.dsh`。可在插件行用 `dataDir` 指定其他目录
（绝对路径；支持 `~` 展开；相对路径按进程工作目录解析）。

| 路径 | 内容 |
| --- | --- |
| `memory.db` | SQLite 数据库：记忆、FTS 索引、链接、命中、Vault 条目（仅密文）、审计日志、梦境运行、设置覆盖。 |
| `memory.db-wal`、`memory.db-shm` | 数据库打开时的 SQLite WAL 文件，备份时须与 `memory.db` 一起。 |
| `memory.lock` | 首次初始化保险库与梦境运行的跨进程锁。没有 DSH 进程运行时可安全删除。 |
| `vault-key.json` | 被包裹的保险库密钥与 KDF 参数。**丢失会使 Vault 条目永久无法解密。** 使用保险库请备份它。 |
| `exports/` | `memory_export` 文档的默认目录。 |
| `cold-index/` | 仅当 `retrieval.cold.enabled` 打开时存在：L3 池的本地 LanceDB 镜像。可安全删除，下次梦境运行会重建。 |

数据库在首次使用时创建并自动迁移；重复打开插件是安全的。

## 5. 首次运行与保险库

- 插件以**空配置**加载即可使用：手动保存与关键词检索立即可用。
- 保险库初始为**锁定**。打开 **记忆 → Vault**，首次使用时输入 passphrase 创建，或使用已设置的
  passphrase 解锁。Windows 上用 DPAPI 保护密钥；macOS/Linux 的 `keyProtector: "auto"` 使用纯 Node
  的 passphrase protector，Windows 上 DPAPI 不可用时也会回退到它。
- passphrase **无法找回**。若 Vault 已有条目而密钥文件丢失，UI 会拒绝创建新库（否则现有条目将永久
  无法解密），并要求恢复密钥文件。普通记忆不受影响。
- 在另一台机器恢复保险库请用 `vault_export` → `vault_import`（或带 `includeVault` 的完整备份导出），
  不要只复制 `vault-key.json`。

provider 示例见 [configuration.md](configuration.md)，完整威胁模型见 [security.md](security.md)。

## 6. 升级

1. 用与安装相同的命令把新版本装进 profile。
2. 重载/重启 DSH。
3. 下次打开时自动迁移 schema；被**更新版本**写过的数据库会被拒绝，而不是被降级迁移。
4. 大版本升级前先备份：带 passphrase 的 `memory_export`，或（停止后）复制 `memory.db`（含
   `-wal`/`-shm`）与 `vault-key.json`。

## 7. 卸载

移除插件行只会停止插件，数据仍在磁盘上。彻底删除：

1. 卸载 bundle（或移除插件行与包）。
2. 停止 DSH。
3. 删除 `<DSH_HOME>/memory-pro`（或配置的 `dataDir`）。这会永久删除记忆数据库**与** Vault 密钥文件。

## 8. 排错

| 现象 | 原因与处理 |
| --- | --- |
| `node:sqlite` / `DatabaseSync` 报错 | Node.js 低于 22.5。升级 DSH 运行时使用的 Node。 |
| `memory_stats` 显示 `degraded: true` | embedding/rerank 被禁用、未配置，或凭据缺失。检索仍可依靠 FTS 工作。 |
| 不会自动产生记忆 | 抽取被关闭（`extraction.enabled`）、模型路由未设置（`extraction.model: "session"` 但没有默认模型）、provider 调用失败，或文本未通过准入门槛。检查库与插件日志；手动 `memory_save` 仍可用。 |
| vault 工具返回 `vault-locked` | 在 **记忆 → Vault** 解锁。自动锁定默认空闲 15 分钟后触发。 |
| reveal/export/delete 返回 `approval-unavailable` | 宿主没有挂载审批服务，安全路径被拒绝。用户主动操作请用设置/记忆页面，或挂载审批服务。 |
| 保险库初始化报 `protector-failed` | 密钥保护器失败（例如 DPAPI/PowerShell 子进程超时）或永久不可用。初始化会失败且**不写** key file，因此瞬时故障不会把保险库静默降级为用户未选择的 passphrase-only 文件。修复环境后重试。 |
| 出现 `vault key protection degraded` 警告 | DPAPI 不可用（没有 PowerShell helper、无法加载 `ProtectedData`），已使用 passphrase protector。保险库可用，但安全等级降低为 passphrase + 机器绑定。 |
| 面板没有出现 | 客户端半未加载：刷新 DSH Web，确认包已安装进 profile，并检查浏览器控制台的 client contribution 错误。 |
| 高并发下 `SQLITE_BUSY` | 数据库已启用 WAL 与 5 秒 busy timeout。重试；尽量避免两个 DSH 进程共用同一个 `dataDir`。 |

## 9. 备份

- **记忆与链接**：带 passphrase 的 `memory_export`（文件留在 `<dataDir>/exports` 内，越界的 `path`
  会以 `path-not-allowed` 拒绝），或 Vault 标签页的备份区块（`exportBackup`/`importBackup`）。
  `memory_import` 在同样的路径守卫下只从该目录读取。
- **保险库**：带 passphrase 的 `vault_export`（需审批），或在已解锁时用 `memory_export` +
  `includeVault` + passphrase（面向模型的导出每次都会请求 DSH 审批；Vault 标签页的下载按钮不会）。
- **在另一台机器导入后**：备份不含向量。关键词（FTS）检索立即可用；运行 `memory_reindex` 为向量
  缺失**或由其他 embedding 模型/维度产生**的 active 记忆重新生成 embedding（每次默认 100、上限
  500；未配置 provider 或调用失败时返回带 `reason` 的 `degraded`）。
- **整个数据库**：DSH 停止后一起复制 `memory.db`（含 WAL）与 `vault-key.json`。注意：直接复制文件不能
  跨机器使用 Vault（密钥文件与机器绑定），跨机器请用加密导出。
