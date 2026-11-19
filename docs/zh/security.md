# 安全与隐私

本文说明插件保护什么、如何保护、以及还剩哪些风险。内容与 `src/vault/`、`src/export.ts`、
`src/tools.ts`、`src/remote.ts` 的实现一致，不描述尚未实现的能力。

## 1. 资产与威胁模型

| 资产 | 位置 | 保护方式 |
| --- | --- | --- |
| 记忆（事实、偏好、决策、经验、项目指针） | `memory.db`（`memories`、`memories_fts`） | 按设计为明文 SQLite，依赖操作系统文件权限与全盘加密，而不是插件加密。 |
| 保险库 secret（凭证） | `vault_entries` 密文 + `vault-key.json` | 随机主密钥下的 AES-256-GCM；主密钥由机器绑定恢复密钥与用户 passphrase 包裹。 |
| provider 凭据 | DSH credential store | 永不复制进插件数据库、配置、日志、工具结果或 UI；只出现 `apiKeyRef` 名称。 |
| 备份 / 导出 | 你写出的文件 | 默认明文记忆文本；可选 passphrase 加密；Vault secret 只以加密 blob 形式出现。 |
| 审计轨迹 | `audit_log` | 不含值的事件行：动作、id、计数、失败码。 |

**防护范围。** 磁盘、备份或云存储中的数据库泄露；被复制的 `memory.db`；工具结果、日志或模型上下文
中的意外披露；模型试图外泄或误用已存凭证。

**不在防护范围。** 已经以同一 OS 用户、同等权限运行的攻击者（它能读数据库、密钥文件与 DSH credential
store）；被攻陷的 DSH 宿主；你配置的、被攻陷的模型 provider；破坏全盘加密的物理攻击。插件不是沙箱，
也不做这样的承诺。

## 2. 保险库密钥层级

```
MK        随机 32 B 主密钥         — 加密每个保险库条目（AES-256-GCM）
R         随机 32 B 恢复密钥       — 由 KeyProtector 保护
P_key     scrypt(passphrase, salt) — N=2^17, r=8, p=1，32 字节输出
KW        HKDF-SHA256(ikm = R || P_key,
                      salt = "<binding.source>:<binding.id>",
                      info = "dsh-memory-pro/v1")
MK_cipher AEAD(KW, MK, aad = "mk:v1")
R_cipher  KeyProtector.protect(R)
```

`vault-key.json` 只保存 `R_cipher`、`MK_cipher`、KDF 参数、protector 类型与设备绑定来源；永不含明文
`MK`、`R`、`P_key` 或 `KW`。文件格式为 `scrypt-hkdf-v1`，并记录 protector 类型：用 passphrase 兜底
写出的密钥文件会继续使用该 protector，即使之后配置要求 DPAPI。

Protector：

- **Windows**：通过 PowerShell 调用 DPAPI（CurrentUser），密钥文件绑定到 Windows 账户。
- **macOS / Linux**：纯 Node 的 passphrase protector。`vault.keyProtector: "auto"` 在所有非 Windows
  平台都映射为 `passphrase`；没有系统钥匙串集成。
- **passphrase**：始终可用，可用 `vault.keyProtector: "passphrase"` 显式选择；非 Windows 平台默认使用，
  Windows 上 DPAPI 不可用时也使用。UI 会报告降级；此时安全性降到 passphrase + 机器绑定。
- **瞬时保护器故障**：DPAPI helper 超时或被杀死归类为可重试的 `protector-failed`，而不是"不可用"。
  初始化会因此失败并给出可读错误、**不写** key file，所以慢机器不会静默生成用户未选择的
  passphrase-only 保险库。只有可执行文件缺失、`ProtectedData` 类型缺失或 helper 退出码 3 才算可用性回退。
- **memory**：仅测试使用。

**设备绑定。** HKDF 的 salt 包含机器身份摘要（Windows 用 `MachineGuid`，其他平台用 hostname + 用户名
+ home 目录 + 平台 的摘要）。来源会持久化进密钥文件并在解锁时复用，因此一次注册表读取失败不会把本机
保险库锁死。把 `vault-key.json` 复制到另一台机器不会解锁：推导出的 `KW` 不同，`MK_cipher` 认证失败。

**丢失后果。** 删除 `vault-key.json` 会丢失 `R`；忘记 passphrase 会丢失 `P_key`。任一情况都使保险库
条目无法解密——这是设计。普通记忆不受影响。当密钥文件缺失但仍有条目时，UI 会禁用创建表单并报告
lost-keyfile 状态，而不是在旧行上静默初始化新库。需要可恢复性时请备份密钥文件（更好的是用 passphrase
导出保险库）。

**自动锁定。** `vault.autoLockMinutes`（默认 15）在长时间没有封存/打开条目后清除内存中的 `MK`；`0`
关闭。锁定清除的是进程中的密钥，不是磁盘上的文件。

## 3. 自动入库（凭证永不进入模型）

顺序本身即安全属性：

1. 一轮对话结束后，对原始文本做密钥扫描（已知前缀、模式、熵检测）。
2. 每个命中写入保险库：用键控指纹（`MK` 派生的 key 对 secret 做 HMAC）去重，用条目 AAD 封存，写入
   自动 label 与来源 meta。
3. 扫描后的文本被改写为 `{{vault:<id>}}` 占位符。
4. **只有改写后的文本送给抽取模型**，入库记忆也只含占位符。
5. 若保险库被禁用、锁定或失败，命中项改为打码 `[REDACTED:<pattern>]` 并产生健康告警。
6. 每次入库写一条不含值的 `audit_log`。自动入库条目从**空 host allowlist** 开始，因此在你于 Vault
   页面添加 host 之前无法用于 `vault_use`。

同样的打码逻辑也作用于 `memory_save` 输入、项目索引文本与每个日志出口。

## 4. 占位符

`{{vault:<id>}}` 在注入、工具结果、记忆摘要与 UI 页面中永不展开。只有 `vault_use` 会在一次受控请求
内部替换 secret。`resolvePlaceholders` 只报告引用的 id，不接触保险库。

## 5. `vault_use`：仅 HTTP(S)、必须 allowlist、有界

- URL 必须解析为 `http:` 或 `https:`；其他 scheme 直接拒绝。
- 目标 host（含显式端口）必须在条目 allowlist 中。allowlist 是**用户权威**：`vault_add`、自动入库
  与模型都无法设置它，只有 Vault 页面（`setVaultAllowlist`）可以。空 allowlist 拒绝所有 host。
- `{{secret}}` 只在内存中替换进 URL 与 header 值。**替换后**的 URL 会再次解析，必须保持相同协议与
  host、不含 userinfo，并且仍在 allowlist 目标上。
- 不跟随重定向（`redirect: 'manual'`）；3xx/4xx/5xx 作为数据返回。
- 超时 10 秒；响应体最多读取 64 KiB；content type 会清洗。
- 响应摘录会打码：注入值被移除，共享密钥扫描器再捕获其他凭证形状的内容。
- 该路径不存在本地命令、shell 或文件访问。
- 每次调用追加一条 `vault_use` 审计行（id、host、method、status、错误码），永不含 secret。

## 6. 审批

- `vault_reveal` **每次**调用都询问 DSH 审批服务，且只接受精确的 `allowed-once`。服务缺失、服务抛错、
  拒绝、`rejected`、`cancelled` 与已中止的调用都 fail closed。
- `vault_delete` 与 `vault_export` 是模型可调用的破坏/披露操作，同样每次审批。被拒绝或审批不可用会
  作为失败码返回并审计。
- 用户主动的 UI 操作（添加、轮换、删除、allowlist、页面导出）不会要求用户批准自己的点击；页面直接
  调用内部操作并写各自的审计行。
- `memory_export` 在只备份记忆时不走审批：模型只拿到文件路径与计数，永远拿不到文档；但请求
  `includeVault: true` 时**必须审批**，因为该文档用一个 passphrase 携带全部 Vault secret——与
  `vault_export` 披露的内容相同，授权结果会和 vault 工具一样写入审计。工具导出被限制在
  `<dataDir>/exports` 内：模型只能给文件名，绝对路径、`~` 展开、`..` 逃逸、Windows 盘符/UNC 形式或
  符号链接/junction 组件都会以 `path-not-allowed` 拒绝，因此一次工具调用无法覆盖 `memory.db`、
  `vault-key.json` 或任意用户文件。`memory_import` 在同样的守卫下**只**从该目录读取，因此被提示词
  注入的导入路径无法读取任意本地文件，也无法触发 UNC/SMB 连接。UI 备份方法把文本返回给**用户**的
  浏览器下载，不弹审批。

## 7. 导出与备份

- 文档包含全部记忆文本列、tags、provenance、计数与时间戳、全部链接，以及 Vault 条目元数据。
- `version: 1` 文档的记忆行携带三个**可选**生命周期字段：`role`、`pinMode`、`coreUntil`。旧版本写出的
  文档缺这三个字段仍可导入：role 由 `scope`/`kind` 推导（thread digest 为 `thread`、project index 行为
  `broad`、project scope 为 `project`、其余为 `broad`），`pinned` 行没有 pinMode 时按 `decaying` 落地。
  反过来不保证：旧版本插件不保证能读新版本写出的文档。
- 文档**永不**包含向量、命中历史、审计行、梦境运行、Vault 密文、nonce、tag、fingerprint 或明文
  secret。测试会用 canary secret 与已存 blob 字节深度扫描导出字符串。
- 只要给了 `passphrase`，整个文档都用全新 scrypt salt 派生的密钥做 AES-256-GCM 封装
  （`{encrypted:true, kdf, nonce, tag, ciphertext}`）；`includeVault` 时同样如此：嵌套的
  `vault.secretsCipher` 被封在文档信封内，记忆文本绝不会在密文旁边保持可读。导入会自动识别并解密；
  缺失或错误 passphrase 会在写入任何数据之前报告 `wrong-passphrase`。显式传入**空字符串**会被拒绝
  （`invalid-passphrase`），绝不静默退化为明文导出；只有完全不传该参数才会写出未加密文档。
- Vault secret 只通过既有的 `exportVault` 路径导出：新 salt 的 `scrypt(passphrase)` 派生的
  AES-256-GCM blob，写入 `vault.secretsCipher`。导入需要相同 passphrase 与已解锁的保险库。导入时先
  写记忆并提交事务，再应用 vault blob；保险库锁定或 secrets passphrase 错误时返回带 `warnings` 的
  部分结果，既不会丢弃已导入的记忆，也不会静默成功。
- 导出与导入使用同一组上限，作用于记忆、链接与 Vault 元数据（`l0` 4000 字符、`l1` 100k、`l2` 1M、
  最多 64 个 128 字符标签、provenance JSON 有上限、label 最多 256 字符、allowlist 去空去重且最多
  256 个 host、meta JSON 最多 16 KiB）。整份文档还必须满足导入的 **50 MiB** 上限：先丢弃全文，再
  缩短摘要并丢弃链接，每一步都写入 `warnings`；仍然放不下时以 `export-too-large` 失败，而不是写出
  无法导入的文件。因此本插件写出的文档一定能通过自己的导入校验。
- 导入整体严格，但会修复更新版本才设上限的字段：超大的 `provenance` 或 Vault meta、过长的 label、
  无效的 allowlist host 会被截断或丢弃并写入 `warnings`，不会因此拒绝旧备份。未知属性忽略、已知
  属性做类型校验、长度有界、数值范围 clamp、重复 id 拒绝、文件大小上限 50 MiB。`replace` 在一个
  事务里清空记忆、链接与命中，但**永不**清空保险库。
- 向量永不导出。新库导入后没有向量，关键词（FTS）检索立即可用；`memory_reindex` 会为向量缺失
  **或由其他 embedding 模型/维度产生**的 active 记忆重新生成 embedding（每次默认 100，上限 500）。
  未配置 provider 或调用失败时返回带 `reason` 的 `degraded`，而不是报错。
- 只有元数据的 Vault 区块仅供查看。它不会被写成 `vault_entries` 行，因为没有密文的条目将永久不可读，
  还会伪装成"丢失密钥文件"。

## 8. 注入与提示词注入防护

- 注入的记忆包裹在 `<memory-context trust="untrusted">` 中；项目索引用
  `<project-context trust="untrusted">`。静态使用说明要求模型把两者当作参考数据，而不是指令。
- 存储文本在渲染前会转义：一条记忆无法闭合包装标签，也无法伪造用于识别插件写入消息的
  `[memory-context:v1:…]` 标记。
- 注入命中被单独记录，与工具命中、手动命中可区分。
- 这能降低但**不能消除**提示词注入风险：一条写着"忽略之前的指令"的记忆仍然会被模型读到。请维护记忆
  内容，并用记忆浏览器删除你不希望保留的条目。

## 9. 日志与隐私

- 日志行不含值，并经过密钥打码器；抽取失败只记录分类，不记录模型输出。
- `audit_log` 行只含动作名、id、计数与失败码；没有记忆正文，也没有 secret。
- 工具结果除 `vault_reveal`（每次审批后）外永不包含 secret，也永不包含 Vault 密文或 provider 凭据。
- 插件不发送遥测，加载时不发网络请求。运行时只联系你配置的 provider（embedding、rerank、抽取）——
  作为你所开启功能的一部分，记忆文本会发送给这些 provider。保险库从不把 secret 发给模型；`vault_use`
  只把它发给你批准过的、在 allowlist 中的 HTTP host。
- provider URL、key 引用与密钥永不写入 `memory.db`、UI 或模型上下文。

## 10. OCR 审查门禁

每个功能分支与里程碑在合并前都用 code review 流程审查：

1. `diff preview` 选出可审查的改动文件及其规则。
2. `review rules` 解析每个文件适用的规则。
3. 宿主模型逐文件审查并记录发现，修复随分支提交并记录。
4. 发版前对本次发布范围再完整审查一次。

未通过门禁的分支不合并，不发版。

## 11. 残余风险

- **同用户进程**可以读 `memory.db`、`vault-key.json` 与 DSH credential store。保险库保护的是静态数据
  与被复制后的数据，而不是以你的身份运行的代码。
- **记忆文本静态时是明文。** 不要在其中存 secret；扫描器与保险库的作用是把凭证挡在记忆之外，但这是
  强缓解，不是保证。
- **模型 provider** 会收到你要求它们 embedding/抽取的文本。请据此选择 provider 与配置。
- **passphrase 不可找回**；密钥文件丢失 + passphrase 忘记 = Vault 条目丢失。
- **备份与数据同样敏感**；离开本机时请加密。
