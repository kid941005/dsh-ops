# Bash 与 PowerShell 共存

English: [Bash and PowerShell coexistence](shell-coexistence.md).

`ops_bash` 是独立的 Bash 命令工具。Windows 上由本地 Niubash（或显式 `bashPath`）执行，不是 Linux、WSL 或 PowerShell；不会改写宿主 OS。POSIX 上仅 `ops-ptc` 默认发布 `ops_bash` 并解析宿主 Bash，其它内置预设继续使用宿主 shell。内置预设（`ops-ptc` 除外）仅在 Windows Bash 替代工具实际可调用时隐藏宿主 PowerShell。

## 默认值与显式选择

- 内置 preset 默认开启 Bash 配置；Windows 上各内置模式可发布 Bash，POSIX 上只有 `ops-ptc` 发布 `ops_bash`。自定义 preset 的 `hidePwsh` 仍默认关闭，不随 `replaceOfficial` 文件工具设置推导。
- `global.hidePwsh` 仍默认开启，但只是允许隐藏的总闸。只有 preset 的隐藏开关开启、总闸允许、Windows 当前 Agent 确实可调用 Bash 且未开启 pwsh7 联动时，才隐藏 `pwsh` 和 `pwsh_persistent`。`ops-ptc` 丢弃上游的 `tool-bash`/`tool-pwsh` 行并发布自己的 `ops_bash`；它的 PTC 作用域锁隐藏继承的非 OPS 工具，因此这套 `hidePwsh` 替换逻辑不适用于它。
- 旧配置中显式保存的 `hidePwsh: false` 或 `true` 均被尊重，不静默迁移；总闸显式关闭可阻止隐藏。Bash 路径缺失或权限/宿主服务使 Bash 无法发布时，保留官方 PowerShell fallback；同时提示词会明确说明该槽位不可用并引用解析的 `source` 与 `detail`（含部署侧修复办法），而不是留下一个空段落让模型以为这里本该没有 Bash。
- `other.pwsh7Link` 默认开启，保留官方 `pwsh` 供内置 PowerShell 7 运行时接管，门禁由 `other.pwsh7Gate` 控制；显式关闭优先。原 `dsh-win-pwsh7` 伴侣插件已并入本包，不再需要单独安装 companion；旧 profile 若仍装有外部版本请卸载，避免两个插件同时管理同一个 `pwsh` 工具。OPS 不修改第三方插件、安装顺序或 profile。

## 内置 PowerShell 7 运行时

Windows 上 OPS 已内置原 `dsh-win-pwsh7` 的 PowerShell 7 监管能力。门禁开启时，在探测确认实际运行时为 PowerShell 7（普通 `pwsh.exe` 或版本稳定的 Store 家族别名）之前，宿主 `pwsh` 工具调用会被拒绝，绝不静默回退到 Windows PowerShell 5.1。模型可用 `pwsh7_status` 获取精确的 profile 配置补丁，或用 `pwsh7_install` 通过 UI Automation 打开 Microsoft Store 并点击安装；安装前会先确认当前无 VPN，且作为后台任务运行。`other.pwsh7OverridePath` 可固定自定义 `pwsh.exe` 路径。关闭 `other.pwsh7Gate` 即恢复宿主 `pwsh` 的默认行为，不卸载任何东西。该运行时仅限 Windows，其它平台不注册工具或提示。内置运行时跟随上游 `xinspark/dsh-win-pwsh7` v0.3.4（MIT；上游已在 DSH 0.4.0-rc.2 上复核门禁契约）；来源与本地差异记录在 `docs/PROVENANCE.md`。

## 提示词与执行契约

OPS 在 Bash 槽位顺序注册自己的 `dsh-ops:tool-bash:<consumer>` 段，仅对实际可调用该工具的 Agent 输出。它不注册或覆盖 `tool:pwsh`；原 PowerShell schema 与提示词仍属于宿主。重载、停用与释放会清理 OPS 工具和段落，不重写共享 registry、不污染其它 Agent。

Bash 使用 Bash 引号、`$VAR`、`$(command)`、重定向和管道；每次是新的非 login shell，状态不跨调用保留。`command` 与 `script_path` 二选一，后者指向既有 Bash 脚本。相对 `workdir` 以当前 session 工作目录为基准；Windows 可写 `D:/repo` 或 `/d/repo`，无驱动器的 `/tmp`、`/` 不是 Windows `workdir`。命令内部使用 MSYS 路径并正确引用空格。

权限仍由宿主 session sandbox 与审批决定，不能换 shell 绕过拒绝。`description` 必填。先检查 `kind`：`foreground` 有 `status`、可能为空的 `exitCode`、stdout/stderr 与失败时的 `failure.code/effectState/retry`；`background` / `promoted` 有 `jobId`，不是执行完成。仅有宿主 jobs 时声明后台参数，使用 `job_output` 收集、`job_kill` 停止；没有 jobs 时前台超时会停止命令。输出有界，截断与 spill 路径不表示内容完整。没有退出码不能当成功；effects unknown 先查后置状态，不盲目重复。不伪造 PowerShell 的退出 marker。

回归测试使用真实 Cordis tools / systemPrompt 注册、assemble 和 Bash subprocess，并包含固定版本第三方 bridge（来源与 MIT 许可证见 `test/fixtures/shell-slot-pwsh7/README.md`）；这不是所有未来 companion 版本的兼容保证。没有修改或部署真实 Desktop/Web/profile。
