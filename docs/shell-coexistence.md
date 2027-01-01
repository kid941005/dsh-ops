# Bash and PowerShell coexistence

中文：[Bash 与 PowerShell 共存](Bash与PowerShell共存.md).

`ops_bash` is an independent Bash command tool. Windows uses Niubash (or an explicit `bashPath`), not Linux, WSL or PowerShell. OPS does not rewrite the host OS. On POSIX, only `ops-ptc` publishes `ops_bash` by default and resolves the host Bash; other built-in presets keep the host shell. Built-in presets other than `ops-ptc` hide host PowerShell only while their Windows Bash replacement is callable.

## Defaults and explicit choices

- Built-in presets enable Bash configuration; built-in modes can publish Bash on Windows, while on POSIX only `ops-ptc` publishes `ops_bash`. Custom presets still default `hidePwsh` to false; file-tool `replaceOfficial` does not imply shell hiding.
- `global.hidePwsh` remains true by default, but is only an allow gate. Hiding `pwsh` and `pwsh_persistent` requires enabled preset hiding, the global gate, a callable Bash tool in that Windows agent, and no active pwsh7 link. `ops-ptc` drops the upstream `tool-bash`/`tool-pwsh` rows and publishes its own `ops_bash`; its PTC surface lock hides inherited non-OPS tools, so this `hidePwsh` replacement logic does not apply to it.
- Previously saved explicit `hidePwsh: false` or `true` is respected, not silently migrated. An explicit global false vetoes hiding. When Bash is missing or cannot be published under the current authority/services, official PowerShell stays available as fallback, and the prompt states that the slot is unavailable, quoting the resolution `source` and `detail` (which carries the deployment remedy) instead of leaving an empty section that reads as "this deployment has no Bash".
- `other.pwsh7Link` (default on) keeps official `pwsh` visible for the built-in PowerShell 7 runtime, whose gate is controlled by `other.pwsh7Gate`. Explicit off wins. The former `dsh-win-pwsh7` companion is now built into this package, so no separate companion is required; remove an older external copy to avoid two managers for the same `pwsh` tool. OPS does not modify third-party plugins, bundle order or profiles.

## Built-in PowerShell 7 runtime

On Windows, OPS embeds the PowerShell 7 supervision formerly shipped as `dsh-win-pwsh7`. When the gate is on, calls to the host `pwsh` tool are refused until detection proves the effective runtime is PowerShell 7 (an ordinary `pwsh.exe` or the version-stable Store family alias) — never a silent fallback to Windows PowerShell 5.1. The model gets `pwsh7_status` for the exact profile patch and `pwsh7_install` to open Microsoft Store and click Install via UI Automation; the install asks first whether a VPN is active and runs as a background job. `other.pwsh7OverridePath` pins a custom `pwsh.exe`. Turning `other.pwsh7Gate` off restores plain host `pwsh` behaviour without uninstalling anything. The Windows-only runtime registers no tools or prompts on other platforms. The built-in runtime tracks upstream `xinspark/dsh-win-pwsh7` v0.3.4 (MIT; upstream re-verified its gate contracts on DSH 0.4.0-rc.2); provenance and local differences are recorded in `docs/PROVENANCE.md`.

## Prompt and execution contracts

OPS registers its own `dsh-ops:tool-bash:<consumer>` section at the Bash order, rendered only for agents that can actually call the tool. It never registers or overrides `tool:pwsh`; the PowerShell schema and guidance remain host-owned. Reload, disabling and disposal clean up OPS tools and sections without rewriting the shared registry or leaking into other agents.

Bash uses Bash quoting, `$VAR`, `$(command)`, redirection and pipelines. Each call is a fresh non-login shell without persistent shell state. Provide exactly one of `command` or `script_path`, the latter naming an existing Bash script. Relative `workdir` uses the current session directory. On Windows use `D:/repo` or `/d/repo`; drive-less `/tmp` or `/` is not a Windows `workdir`. Inside commands use MSYS paths and quote spaces.

The host session sandbox and approval remain authoritative; switching shells cannot bypass denial. `description` is required. Check `kind` first: `foreground` includes `status`, possibly null `exitCode`, stdout/stderr and failure `code/effectState/retry`; `background` / `promoted` includes `jobId`, not completion. Background parameters exist only with host jobs; use `job_output` to collect and `job_kill` to stop. Without jobs, the foreground deadline stops the command. Output is bounded; truncation and spill paths do not mean completeness. A missing exit code is not success; inspect postconditions before repeating unknown effects. No PowerShell exit marker is fabricated.

Regression tests use real Cordis tools/systemPrompt registration, assembly and Bash subprocess execution, plus a pinned third-party bridge (source and MIT license in `test/fixtures/shell-slot-pwsh7/README.md`). This is not a guarantee for all future companion versions. No real Desktop/Web/profile is modified or deployed.
