/** Windows PowerShell 7 detection, effective-runtime reading and the pwsh gate. */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export const EXECUTOR_PACKAGES: ReadonlySet<string> = new Set(['@deepseek-ai/dsh-pwsh-sandbox', 'dsh-plugin-desktop/windows-pwsh-sandbox'])
const WINDOWS_POWERSHELL_51 = /[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/iu
const WINDOWS_POWERSHELL_51_VERSION = '5.1'
const EXECUTION_ALIAS = /[\\/]WindowsApps[\\/]/iu
const STORE_VERSIONED = /[\\/]WindowsApps[\\/][^\\/]*_\d+\.\d+[^\\/]*__/iu
const MINIMUM_MAJOR = 7
const PROBE_MAX_BYTES = 4096
const PROBE_GRACE_MS = 5000
export const SOURCE_ROW_ID = 'pwsh-sandbox'
export const STORE_PRODUCT_ID = '9MZ1SNWT0N5D'
export const STORE_PROTOCOL = `ms-windows-store://pdp/?ProductId=${STORE_PRODUCT_ID}`
export const MANUAL_STORE_STEPS = `press Win+R, paste ${STORE_PROTOCOL} and press Enter; if the Store page does not load, disconnect any VPN and fully restart Microsoft Store; then click Install`
export const HINT_SECTION = 'tool:pwsh-runtime'
export function envMs(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}
export const INSTALL_TICK_MS = envMs('DSH_WIN_PWSH7_TICK_MS', 15000)
export const RECHECK_DELAY_MS = envMs('DSH_WIN_PWSH7_RECHECK_MS', 15000)
export const GATE_TTL_MS = envMs('DSH_WIN_PWSH7_GATE_TTL_MS', 60 * 1000)
export const STORE_UI_LOAD_TIMEOUT_MS = envMs('DSH_WIN_PWSH7_STORE_UI_TIMEOUT_MS', 90 * 1000)
export const RECHECK_ATTEMPTS = 8

export function isSet(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0 }
export function describe(error: unknown): string { return error instanceof Error ? error.message : String(error) }
export function majorOf(version: string | undefined): number | undefined {
  if (version === undefined) return undefined
  const major = Number.parseInt(version.split('.')[0] ?? '', 10)
  return Number.isSafeInteger(major) ? major : undefined
}

export function isSpawnable(file: string): boolean {
  try { const stat = fs.lstatSync(file); return stat.isFile() || stat.isSymbolicLink() } catch { return false }
}

/** Equivalent of the host's resolvePwshPath for a Windows machine. */
export function resolvePwshPath(configured: string | undefined, env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string {
  if (isSet(configured)) return configured
  if (platform !== 'win32') return 'pwsh'
  const candidates: string[] = [
    path.join(env.ProgramFiles ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    ...(env.PATH ?? env.Path ?? '').split(';').map(entry => entry.trim().replace(/^"|"$/gu, '')).filter(Boolean).map(entry => path.join(entry, 'pwsh.exe')),
    path.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ]
  for (const candidate of candidates) if (isSpawnable(candidate)) return candidate
  return 'pwsh'
}

export type PwshOrigin = 'ordinary' | 'store-alias' | 'store-package'
export function originOf(file: string): PwshOrigin {
  if (!EXECUTION_ALIAS.test(file)) return 'ordinary'
  return STORE_VERSIONED.test(file) ? 'store-package' : 'store-alias'
}
export function inPlace(origin: PwshOrigin | undefined): boolean { return origin === 'ordinary' || origin === 'store-alias' }
export function labelOf(candidate: { origin?: PwshOrigin }): string {
  if (candidate.origin === 'store-alias') return 'Store family alias'
  if (candidate.origin === 'store-package') return 'version-numbered Store path'
  return 'ordinary file'
}
export function unpinnableWarning(candidate: { usable: boolean; origin?: PwshOrigin }): string | undefined {
  return candidate.usable && candidate.origin === 'store-package' ? 'That path runs, but do not pin it: a version-numbered Store path moves on every update.' : undefined
}

function familyAliasOf(packagePath: string): string | undefined {
  const parts = packagePath.split(/[\\/]/u)
  const packageDir = parts.at(-2)
  if (packageDir === undefined) return undefined
  const segments = packageDir.split('_')
  if (segments.length < 3) return undefined
  const family = `${segments[0]}_${segments.at(-1)}`
  const alias = path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps', family ?? '', 'pwsh.exe')
  return isSpawnable(alias) ? alias : undefined
}

export interface ProbeCache { readonly versions: Map<string, Promise<string | undefined>> }
export function createProbeCache(): ProbeCache { return { versions: new Map() } }

function probeUncached(exe: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const encoded = Buffer.from('$PSVersionTable.PSVersion.ToString()', 'utf16le').toString('base64')
    let output = '', settled = false
    let timer: NodeJS.Timeout | undefined
    let child: ReturnType<typeof spawn>
    const finish = (value: string | undefined) => { if (settled) return; settled = true; if (timer !== undefined) clearTimeout(timer); resolve(value) }
    try {
      child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch { finish(undefined); return }
    timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } finish(undefined) }, PROBE_GRACE_MS)
    child.stdout?.on('data', (chunk: Buffer) => { if (output.length < PROBE_MAX_BYTES) output += chunk.toString('utf8') })
    child.on('error', () => finish(undefined))
    child.on('close', (code) => {
      if (code !== 0) { finish(undefined); return }
      const line = output.slice(0, PROBE_MAX_BYTES).split(/\r?\n/u).map(value => value.trim()).find(value => /^\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.]+)?$/u.test(value))
      finish(line)
    })
  })
}

export function probeVersion(exe: string, cache: ProbeCache): Promise<string | undefined> {
  const key = exe.toLowerCase()
  let memo = cache.versions.get(key)
  if (memo === undefined) { memo = probeUncached(exe); cache.versions.set(key, memo) }
  return memo
}

export interface Candidate { usable: boolean; path?: string; version?: string; origin?: PwshOrigin; reason?: string }
async function validateCandidate(value: string | undefined, cache: ProbeCache): Promise<Candidate> {
  if (!isSet(value)) return { usable: false, reason: 'no PowerShell 7 installation was found' }
  const file = value.trim()
  if (WINDOWS_POWERSHELL_51.test(file)) return { usable: false, path: file, reason: 'only Windows PowerShell 5.1 is available' }
  if (!isSpawnable(file)) return { usable: false, path: file, reason: `${file} does not exist, so it cannot be a spawn target` }
  const version = await probeVersion(file, cache)
  const origin = originOf(file)
  if (version === undefined) return { usable: false, path: file, origin, reason: `${file} did not report a PowerShell version` }
  if ((majorOf(version) ?? 0) < MINIMUM_MAJOR) return { usable: false, path: file, version, origin, reason: `${file} reported PowerShell ${version}, below the supported 7` }
  return { usable: true, path: file, version, origin }
}

export interface Detection { override?: Candidate; auto?: Candidate; chosen?: Candidate }
export async function detect(overridePath: string | undefined, env: NodeJS.ProcessEnv, cache: ProbeCache): Promise<Detection> {
  const override = isSet(overridePath) ? await validateCandidate(overridePath, cache) : undefined
  const resolved = await validateCandidate(resolvePwshPath(undefined, env, 'win32'), cache)
  const alias = resolved.origin === 'store-package' && resolved.path !== undefined ? familyAliasOf(resolved.path) : undefined
  const auto = alias !== undefined ? await validateCandidate(alias, cache) : resolved
  const chosen = [override, auto].find(value => value?.usable === true && inPlace(value.origin))
  return { ...(override === undefined ? {} : { override }), auto, ...(chosen === undefined ? {} : { chosen }) }
}

export interface ExecutorRow {
  id: string; options?: { id?: unknown; disabled?: unknown; config?: Record<string, unknown> }; disabled?: boolean
  pwshPath?: string; version?: string; usable?: boolean; origin?: PwshOrigin; text: string; config: Record<string, unknown>
}
export async function executorRows(ctx: any, cache: ProbeCache): Promise<ExecutorRow[]> {
  const rows: ExecutorRow[] = []
  try {
    for (const entry of ctx.get('configEditor')?.entries?.() ?? []) {
      const options = entry?.options
      if (typeof options?.name !== 'string' || !EXECUTOR_PACKAGES.has(options.name)) continue
      const id = String(options.id)
      const disabled = entry.disabled === true || options.disabled === true
      const config = options.config !== null && typeof options.config === 'object' ? options.config as Record<string, unknown> : {}
      const declared = config.pwshPath
      if (!isSet(declared)) { rows.push({ id, options, disabled, text: `${id} : (pwshPath not set — the executor probes well-known locations itself)`, config }); continue }
      const checked = await validateCandidate(declared, cache)
      rows.push({ id, options, disabled, pwshPath: declared, ...(checked.version === undefined ? {} : { version: checked.version }),
        ...(checked.origin === undefined ? {} : { origin: checked.origin }), usable: checked.usable, config,
        text: checked.usable ? `${id} : pwshPath = ${declared} (PowerShell ${checked.version}, ${labelOf(checked)})` : `${id} : pwshPath = ${declared} (not a usable PowerShell 7: ${checked.reason})` })
    }
  } catch { /* configEditor unavailable: no rows */ }
  return rows
}

export interface ShellReading { path?: string; version?: string; origin: PwshOrigin; source: string }
export async function shellRuntimeReading(ctx: any, cache: ProbeCache): Promise<ShellReading | undefined> {
  const shell = ctx.get?.('shell')
  if (shell === undefined || shell === null) return undefined
  let file: string | undefined, source: string
  try {
    if (typeof shell.pwshPath === 'string' && shell.pwshPath.length > 0) { file = shell.pwshPath; source = 'shell' }
    else {
      const declared = shell.config?.pwshPath?.get?.()
      if (isSet(declared)) { file = resolvePwshPath(declared, process.env, 'win32'); source = 'shell-config' }
      else { file = resolvePwshPath(undefined, process.env, 'win32'); source = 'resolver' }
    }
  } catch { return { path: undefined, version: undefined, origin: 'ordinary', source: 'shell' } }
  if (!isSet(file) || file === 'pwsh') return { path: file, version: undefined, origin: 'ordinary', source }
  const version = await probeVersion(file, cache)
  return { path: file, version, origin: originOf(file), source }
}

export async function refreshExecutorPath(ctx: any, cache: ProbeCache): Promise<{ before: string; after: string; version: string } | undefined> {
  const shell = ctx.get?.('shell')
  if (shell === undefined || shell === null) return undefined
  let before: unknown
  try { before = shell.pwshPath } catch { return undefined }
  if (typeof before !== 'string' || before.length === 0) return undefined
  try { shell.declaredPwshPath = Symbol('dsh-ops-pwsh7-refresh'); shell.resolvedPwshPath = undefined } catch { return undefined }
  let after: unknown
  try { after = shell.pwshPath } catch { return undefined }
  if (typeof after !== 'string' || after.length === 0 || after === before) return undefined
  const version = await probeVersion(after, cache)
  if (version === undefined || (majorOf(version) ?? 0) < MINIMUM_MAJOR) return undefined
  return { before, after, version }
}

export interface Pwsh7Gate {
  state: 'allow' | 'deny' | 'unknown'; version?: string; path?: string; source: string; reasonCode: string; at: number
  origin?: PwshOrigin; detail?: string; recommended?: { path: string; version?: string; origin?: PwshOrigin }
}
export interface Pwsh7State { gate: Pwsh7Gate; runtimeNote: string; refreshing: Promise<Pwsh7Gate> | null; installFailures: number }
export function initialGate(): Pwsh7Gate { return { state: 'unknown', version: undefined, path: undefined, source: 'unknown', reasonCode: 'detecting', at: 0 } }
export function initialState(): Pwsh7State { return { gate: initialGate(), runtimeNote: '', refreshing: null, installFailures: 0 } }

export function hintFor(version: string): string {
  return (majorOf(version) ?? 0) >= MINIMUM_MAJOR
    ? `The pwsh tool on this machine runs PowerShell ${version}, so && and || work in one command.`
    : `The pwsh tool on this machine is blocked by dsh-ops: it would run Windows PowerShell ${version}, where && and || are parse errors. Do not call it or chain commands with ; — use ops_bash or the bash tool instead, or call pwsh7_status for how to install PowerShell 7.`
}
export function runtimeNoteFor(rows: ExecutorRow[], status: Detection): string {
  const broken = rows.find(row => row.pwshPath !== undefined && !isSpawnable(row.pwshPath))
  if (broken !== undefined) return `The pwsh tool cannot start: an executor row pins ${broken.pwshPath}, which does not exist. dsh-ops blocks calls until this is fixed; call pwsh7_status for the exact profile patch.`
  const version = effectiveRuntime(rows, status)
  return version === undefined ? '' : hintFor(version)
}

export function effectiveRuntime(rows: ExecutorRow[], status: Detection): string | undefined {
  const pinned = rows.find(row => row.disabled !== true && row.options?.disabled !== true && row.pwshPath !== undefined)
  if (pinned !== undefined) return pinned.version
  if (status.auto === undefined) return undefined
  if (status.auto.usable) return status.auto.version
  return status.auto.path !== undefined && WINDOWS_POWERSHELL_51.test(status.auto.path) ? WINDOWS_POWERSHELL_51_VERSION : undefined
}

export function gateFromReading(reading: ShellReading | undefined, rows: ExecutorRow[], status: Detection): Pwsh7Gate {
  const version = reading?.version ?? effectiveRuntime(rows, status)
  const file = reading?.path
  const source = reading?.source ?? 'rows'
  const candidate = [status.override, status.auto].find(value => value?.usable === true && inPlace(value.origin))
  const recommended = candidate?.path === undefined ? undefined : { path: candidate.path, ...(candidate.version === undefined ? {} : { version: candidate.version }), origin: candidate.origin }
  const base: Pwsh7Gate = { state: 'deny', ...(version === undefined ? {} : { version }), ...(file === undefined ? {} : { path: file }), source, origin: reading?.origin, at: Date.now(), reasonCode: 'unknown', ...(recommended === undefined ? {} : { recommended }) }
  if (version !== undefined && (majorOf(version) ?? 0) >= MINIMUM_MAJOR) return { ...base, state: 'allow', reasonCode: 'ok' }
  if (version !== undefined) return { ...base, state: 'deny', reasonCode: 'windows-powershell' }
  if (file !== undefined && !isSpawnable(file)) return { ...base, state: 'deny', version: undefined, reasonCode: 'broken-pin' }
  if (file !== undefined) return { ...base, state: 'deny', version: undefined, reasonCode: 'unknown' }
  const broken = rows.find(row => row.pwshPath !== undefined && !isSpawnable(row.pwshPath))
  if (broken !== undefined) return { ...base, state: 'deny', version: undefined, path: broken.pwshPath, source: 'rows', reasonCode: 'broken-pin' }
  return { ...base, state: 'deny', version: undefined, path: undefined, reasonCode: 'no-ps7' }
}

export interface Pwsh7Mount { overridePath: string | undefined; state: Pwsh7State; env: NodeJS.ProcessEnv; logger?: { warn?(message: string): void } }

export async function refreshGate(ctx: any, mount: Pwsh7Mount): Promise<Pwsh7Gate> {
  const state = mount.state
  if (state.refreshing !== null) return state.refreshing
  state.refreshing = (async () => {
    try {
      const cache = createProbeCache()
      const status = await detect(mount.overridePath, mount.env, cache)
      const rows = await executorRows(ctx, cache)
      let reading = await shellRuntimeReading(ctx, cache)
      if (reading?.version !== undefined && (majorOf(reading.version) ?? 0) < MINIMUM_MAJOR) {
        const refreshed = await refreshExecutorPath(ctx, cache)
        if (refreshed !== undefined) reading = await shellRuntimeReading(ctx, cache)
      }
      state.gate = gateFromReading(reading, rows, status)
      state.runtimeNote = state.gate.version !== undefined ? hintFor(state.gate.version) : runtimeNoteFor(rows, status)
      return state.gate
    } catch (error) {
      state.gate = { state: 'deny', version: undefined, path: undefined, source: 'error', reasonCode: 'unknown', at: Date.now(), detail: describe(error) }
      mount.logger?.warn?.(`dsh-ops: pwsh7 gate refresh failed: ${describe(error)}`)
      return state.gate
    } finally { state.refreshing = null }
  })()
  return state.refreshing
}

export function denialText(reading: Pwsh7Gate): string {
  const at = reading.path === undefined ? '' : ` (${reading.path})`
  const configure = 'configure the executor: call pwsh7_status for the exact pwsh-sandbox.pwshPath patch, apply it to the active profile and reload DSH'
  const install = `install PowerShell 7: ask for pwsh7_install after confirming the VPN is off — it opens Microsoft Store and clicks Install — or manually ${MANUAL_STORE_STEPS}`
  const options = `Do not retry. Tell the user to ${configure}; or ${install}; or turn off the PowerShell 7 gate in dsh-ops settings.`
  switch (reading.reasonCode) {
    case 'windows-powershell': {
      const available = reading.recommended
      const state = available === undefined
        ? `the pwsh tool would run Windows PowerShell ${reading.version}${at}`
        : `PowerShell ${available.version} is available at ${available.path}, but the executor would run Windows PowerShell ${reading.version}${at}`
      const paths = available === undefined ? options : `Do not retry. Tell the user to ${configure}; if that is not possible, ${install}; or turn off the PowerShell 7 gate in dsh-ops settings.`
      return `dsh-ops blocked this call: ${state}. ${paths}`
    }
    case 'broken-pin':
      return `dsh-ops blocked this call: the pwsh tool cannot start — the executor pins ${reading.path}, which does not exist. Do not retry. Tell the user to replace or remove that pwshPath (${configure}); or ${install}; or turn off the PowerShell 7 gate.`
    case 'no-ps7':
      return `dsh-ops blocked this call: no PowerShell 7 is installed or detectable, so the pwsh tool would fall back to Windows PowerShell 5.1. ${options} If PowerShell 7 is installed in a custom location, pass that path to pwsh7_status.`
    case 'detecting':
      return 'dsh-ops is still detecting the PowerShell runtime; the call was not executed. Do not retry; call pwsh7_status, then try again.'
    default:
      return `dsh-ops blocked this call: the PowerShell runtime could not be determined${at}. Do not retry; call pwsh7_status to re-detect, then ${configure}, ${install}, or turn off the PowerShell 7 gate.`
  }
}

function line(label: string, value: string): string { return `${label}: ${value}` }

export interface StatusOptions { explicitPath?: string; cache?: ProbeCache }
export async function renderStatus(ctx: any, mount: Pwsh7Mount, options: StatusOptions = {}): Promise<string> {
  const cache = options.cache ?? createProbeCache()
  const status = await detect(mount.overridePath, mount.env, cache)
  const explicit = options.explicitPath === undefined ? undefined : await validateCandidate(options.explicitPath, cache)
  const rows = await executorRows(ctx, cache)
  let shellReading = await shellRuntimeReading(ctx, cache)
  if (shellReading?.version !== undefined && (majorOf(shellReading.version) ?? 0) < MINIMUM_MAJOR) {
    const refreshed = await refreshExecutorPath(ctx, cache)
    if (refreshed !== undefined) shellReading = await shellRuntimeReading(ctx, cache)
  }
  const liveStale = shellReading !== undefined && shellReading.version !== undefined && (majorOf(shellReading.version) ?? 0) < MINIMUM_MAJOR
  const state = mount.state
  state.gate = gateFromReading(shellReading, rows, status)
  state.runtimeNote = shellReading?.version !== undefined ? hintFor(shellReading.version) : runtimeNoteFor(rows, status)
  const lines: string[] = []
  if (explicit !== undefined) {
    lines.push(explicit.usable ? `Requested path: PowerShell ${explicit.version} (${labelOf(explicit)})\n  ${explicit.path}` : `Requested path rejected: ${explicit.reason}`)
    const warning = unpinnableWarning(explicit)
    if (warning !== undefined) lines.push(warning)
    lines.push('')
  }
  if (status.override !== undefined) {
    lines.push(status.override.usable ? `overridePath accepted: PowerShell ${status.override.version} (${status.override.path})` : `overridePath rejected: ${status.override.reason}`)
    const warning = unpinnableWarning(status.override)
    if (warning !== undefined) lines.push(warning)
    lines.push('')
  }
  lines.push('Executor rows:')
  for (const row of rows) lines.push(`  ${row.text}`)
  lines.push('')
  const enabled = rows.filter(row => row.disabled !== true && row.options?.disabled !== true)
  const shellVersion = shellReading?.version
  const shellMajor = shellVersion === undefined ? undefined : majorOf(shellVersion)
  const shellEffective = shellMajor !== undefined && shellMajor >= MINIMUM_MAJOR && shellReading !== undefined
    ? { id: 'ctx.shell', version: shellVersion, origin: shellReading.origin, path: shellReading.path, source: shellReading.source } : undefined
  const shellUnknown = shellReading !== undefined && shellReading.version === undefined
  const effective = shellEffective ?? (shellUnknown ? undefined : enabled.find(row => row.version !== undefined))
  if (effective !== undefined) {
    if (shellEffective !== undefined) {
      lines.push(`The pwsh tool currently runs on PowerShell ${effective.version} via the executor (${shellEffective.path}).`)
      if (effective.origin === 'store-alias') lines.push('The executor resolves to the version-stable Store family alias: Store updates do not move it, and the ACL sandbox still confines what it runs. Nothing to configure.')
      else if (effective.origin === 'store-package') lines.push('The executor resolves to a version-numbered Store path, which moves on every Store update. Repin the version-stable family alias, or run pwsh7_install.')
      else lines.push('That is the path the executor already resolves; nothing to configure.')
      return lines.join('\n')
    }
    lines.push(`The pwsh tool currently runs on PowerShell ${effective.version} via row ${effective.id}.`)
    const others = enabled.filter(row => row !== effective && row.version !== undefined)
    if (others.length > 0) lines.push(`Other enabled rows (${others.map(row => row.id).join(', ')}) also report a runtime; this reading follows the row order above.`)
    if (effective.origin === 'store-alias') lines.push('That pin is the version-stable Store family alias: Store updates do not move it, and the ACL sandbox still confines what it runs. Nothing to configure.')
    else if (effective.origin === 'store-package') lines.push('That pin is a version-numbered Store path, which moves on every Store update. Repin the version-stable family alias, or run pwsh7_install.')
    return lines.join('\n')
  }
  const target = [explicit, status.override, status.auto].find(candidate => candidate?.usable === true && inPlace(candidate.origin))
  if (target !== undefined) {
    if (!liveStale && rows.every(row => row.pwshPath === undefined) && resolvePwshPath(undefined, mount.env, 'win32') === target.path) {
      lines.push(`PowerShell ${target.version} is in place at ${target.path}, and no executor row pins a path — the pwsh tool picks it up natively. Nothing to configure.`)
      return lines.join('\n')
    }
    const sourceRow = rows.find(row => row.id === SOURCE_ROW_ID)
    const currentConfig = sourceRow?.config ?? {}
    const patchConfig = { ...currentConfig, pwshPath: target.path }
    if (liveStale && shellReading !== undefined) {
      lines.push(`The running executor still resolves to Windows PowerShell ${shellReading.version} (${shellReading.path});`)
      lines.push(`PowerShell ${target.version} is available at ${target.path}. A running executor only re-resolves when its declared pwshPath changes, so pin it in the profile patch and reload DSH:`)
    } else {
      lines.push(`To make the pwsh tool use PowerShell ${target.version} (${target.path}), ${sourceRow === undefined ? 'add' : 'update'} this in the profile patch (~/.dsh/profiles/<profile>/cordis.patch.yml) and restart DSH:`)
    }
    lines.push('', `- id: ${SOURCE_ROW_ID}`, '  config:')
    for (const [key, value] of Object.entries(patchConfig)) {
      if (value === undefined) continue
      lines.push(`    ${key}: ${key === 'pwshPath' ? `'${String(value)}'` : JSON.stringify(value)}`)
    }
    if (Object.keys(currentConfig).some(key => key !== 'pwshPath')) lines.push('', 'The `config` block replaces that row\'s config wholesale; the fields above are the ones the row currently carries, plus pwshPath.')
    else if (sourceRow !== undefined) lines.push('', 'The `config` block replaces that row\'s config wholesale; keep any other fields it has.')
    if (status.override?.usable === true && target === status.override) lines.push('', 'overridePath is only what this plugin probes and recommends; the pwsh tool does not read it. The patch above is what wires the executor.')
    if (target.origin === 'store-alias') lines.push('', 'That path is the version-stable Store family alias — pinning it keeps Store updates from moving it. Prefer an ordinary pwsh.exe when the machine has one.')
    return lines.join('\n')
  }
  const store = [status.override, status.auto].find(candidate => candidate?.usable === true)
  if (store !== undefined) {
    lines.push(`PowerShell ${store.version} was found at a version-numbered Store path (${store.path}).`)
    lines.push('This plugin never pins that path — the next Store update moves it — and no version-stable Store alias or ordinary pwsh.exe was found.')
  } else lines.push(`PowerShell 7: not usable — ${status.auto?.reason ?? 'no candidate was found'}.`)
  lines.push('Three ways forward:')
  lines.push('  1. Install PowerShell 7 from the Microsoft Store — ask for pwsh7_install (this plugin opens the Store page and clicks Install); or choose the manual path below.')
  lines.push(`     Manual install: ${MANUAL_STORE_STEPS}.`)
  lines.push('     A Microsoft Store window will open and must stay open while the script clicks Install; a manual Store install is detected automatically, with no pwshPath pin needed.')
  lines.push('  2. If PowerShell 7 is already installed elsewhere, configure the executor: call pwsh7_status')
  lines.push('     with that path for the exact pwsh-sandbox.pwshPath patch, then reload DSH.')
  lines.push('  3. Turn off the PowerShell 7 gate in dsh-ops settings if PowerShell 7 is not wanted here; nothing is installed then.')
  return lines.join('\n')
}

export function flattenReport(report: string): string { return report.replace(/\n\s*/gu, ' | ') }
