/** Built-in PowerShell 7 runtime: detection, gate, tools and prompt note. */
import type { Context } from '../host/types.js'
import { defineTool } from '../host/tool-definition.js'
import { resolveMergedConfig } from '../settings/merged.js'
import { denialText, describe, createProbeCache, GATE_TTL_MS, HINT_SECTION, initialState, isSet, refreshGate, renderStatus, type Pwsh7Gate, type Pwsh7Mount } from './runtime.js'
import { runInstall, type InstallOptions } from './install.js'

export const PWSH7_STATUS_TOOL = 'pwsh7_status'
export const PWSH7_INSTALL_TOOL = 'pwsh7_install'

/** Settings the built-in runtime reads from the row's `other` section. */
export interface Pwsh7Settings { gate: boolean; overridePath: string }

/** Defaults when the keys are absent: the gate is on and detection is automatic. */
export const PWSH7_DEFAULTS: Pwsh7Settings = Object.freeze({ gate: true, overridePath: '' })

/** Read the built-in runtime's settings from the resolved row config. */
export function readPwsh7Settings(config: unknown): Pwsh7Settings {
  try {
    const merged = resolveMergedConfig(config)
    const raw = merged.other.raw ?? {}
    return {
      gate: raw.pwsh7Gate !== false,
      overridePath: typeof raw.pwsh7OverridePath === 'string' ? raw.pwsh7OverridePath.trim() : '',
    }
  } catch { return { ...PWSH7_DEFAULTS } }
}

/** Snapshot exposed to the settings UI. */
export interface Pwsh7Snapshot {
  platform: string
  enabled: boolean
  overridePath: string
  gate: Pwsh7Gate
  runtimeNote: string
  installFailures: number
}

/**
 * Owns the built-in PowerShell 7 runtime for one mounted row. The controller can exist
 * before its plugin context is bound, so the settings remote can read it at any time.
 */
export class Pwsh7Controller {
  private ctx: any
  private readonly mount: Pwsh7Mount = { overridePath: undefined, state: initialState(), env: process.env }
  private readonly read: () => Pwsh7Settings

  constructor(read: () => Pwsh7Settings = () => ({ ...PWSH7_DEFAULTS })) { this.read = read }

  /** Bind the mounted plugin context; live settings override path is applied before every call. */
  bind(ctx: any): void {
    this.ctx = ctx
    this.mount.logger = ctx?.logger
    this.applySettings()
  }

  private applySettings(): Pwsh7Settings {
    const settings = this.read()
    this.mount.overridePath = isSet(settings.overridePath) ? settings.overridePath : undefined
    return settings
  }

  /** Whether the gate and tools are active on this machine. */
  isEnabled(): boolean { return process.platform === 'win32' && this.ctx !== undefined && this.applySettings().gate !== false }

  /** The current gate and prompt note, refreshed on demand. */
  async refresh(): Promise<Pwsh7Gate> {
    this.applySettings()
    if (this.ctx === undefined) return this.mount.state.gate
    return refreshGate(this.ctx, this.mount)
  }

  /** The full report for the given explicit path, or the current runtime when omitted. */
  async report(explicitPath?: string): Promise<string> {
    this.applySettings()
    if (this.ctx === undefined) return 'The built-in PowerShell 7 runtime is not mounted.'
    return renderStatus(this.ctx, this.mount, { explicitPath, cache: createProbeCache() })
  }

  /** Start the Microsoft Store UI install in the background. */
  async install(exec: any, options: InstallOptions = {}): Promise<string> {
    this.applySettings()
    return runInstall(this.ctx, this.mount, exec, options)
  }

  /** The state the settings page renders. */
  snapshot(): Pwsh7Snapshot {
    const settings = this.applySettings()
    return {
      platform: process.platform,
      enabled: process.platform === 'win32' && this.ctx !== undefined && settings.gate !== false,
      overridePath: settings.overridePath,
      gate: { ...this.mount.state.gate },
      runtimeNote: this.mount.state.runtimeNote,
      installFailures: this.mount.state.installFailures,
    }
  }

  /** The current gate without side effects. */
  get gate(): Pwsh7Gate { return this.mount.state.gate }
}

/** The report output contract shared by both PowerShell 7 tools. */
function reportOutput(): any {
  return {
    schema: { type: 'object', additionalProperties: false, properties: { report: { type: 'string', required: true } } },
    render: (_args: unknown, value: { report: string }) => [{ type: 'text', text: value.report }],
  }
}

const STATUS_DESCRIPTION = 'Report which PowerShell the Harness pwsh tool runs on or can be pointed at on this Windows machine, '
  + 'and produce the exact profile patch for a pinnable one: an ordinary pwsh.exe or the version-stable '
  + 'Microsoft Store family alias, never a version-numbered Store path. '
  + 'Use it when PowerShell commands fail in unexpected ways, or before relying on `&&`.'
const INSTALL_DESCRIPTION = 'Install PowerShell 7 from the Microsoft Store and return a background job id at once: read progress '
  + 'with job_output, stop it with job_kill. It opens the Microsoft Store product page and clicks Install '
  + 'with Windows UI Automation — the same page and button a human would use. If the Store page does not '
  + 'load within about 90 seconds, the report asks the user to disconnect any VPN and fully restart '
  + 'Microsoft Store, then retry or use the manual Win+R path. Before it starts, the user must confirm that '
  + 'no VPN is active (pass vpnOffConfirmed: true); a Store window will open with an explicit notice and '
  + 'must stay open until the install starts. Only run it when the user explicitly asks to install '
  + "PowerShell 7. The Store is the only install path: Windows keeps that package up to date by itself, and there is no second installer. It needs Microsoft Store and network, and never uninstalls anything. After 3 consecutive failed script installs the tool stops starting jobs and asks for the user's explicit confirmation that the VPN/network is fixed before allowing one retry."

/**
 * Mount the built-in PowerShell 7 runtime on a plugin context (Windows only registers tools).
 * @param ctx - the plugin context providing tools and systemPrompt.
 * @param controller - the controller shared with the settings remote.
 */
export function mountPwsh7(ctx: Context, controller: Pwsh7Controller): void {
  controller.bind(ctx)
  const anyCtx = ctx as any
  if (process.platform !== 'win32') return

  ctx.effect(() => {
    void controller.refresh().then((gate) => { anyCtx.logger?.info?.(`dsh-ops: PowerShell 7 runtime gate: ${gate.state}${gate.version === undefined ? '' : ` (${gate.version})`}`) },
      (error: unknown) => { anyCtx.logger?.warn?.(`dsh-ops: PowerShell 7 runtime detection failed: ${describe(error)}`) })
    return () => {}
  }, 'dsh-ops: detect PowerShell 7 runtime')

  ctx.effect(() => {
    try {
      return anyCtx.systemPrompt.section({
        name: HINT_SECTION,
        order: anyCtx.systemPrompt.getSectionOrder('TOOL_PWSH'),
        interpolate: false,
        text: () => controller.snapshot().runtimeNote,
      })
    } catch (error) {
      anyCtx.logger?.warn?.(`dsh-ops: could not register the PowerShell 7 prompt section: ${describe(error)}`)
      return () => {}
    }
  }, 'dsh-ops: PowerShell runtime prompt note')

  ctx.effect(() => {
    const cleanups: Array<() => void> = []
    try {
      cleanups.push(anyCtx.tools.register(defineTool({
        name: PWSH7_STATUS_TOOL,
        description: STATUS_DESCRIPTION,
        parameters: {
          path: {
            type: 'string',
            description: 'Validate this explicit pwsh.exe path. When it is usable and pinnable — an ordinary file, or the version-stable Store family alias — the suggested profile patch points at it.',
          },
        },
        output: reportOutput(),
        execute: async (args: { path?: string }) => ({ report: await controller.report(args?.path) }),
      } as any)))
      cleanups.push(anyCtx.tools.register(defineTool({
        name: PWSH7_INSTALL_TOOL,
        description: INSTALL_DESCRIPTION,
        parameters: {
          vpnOffConfirmed: {
            type: 'boolean',
            description: 'Set true only after the user confirms no VPN is active. If omitted or false, the tool starts nothing and returns the exact question to ask the user, plus the warning that the Store window must stay open.',
          },
          userConfirmedFixed: {
            type: 'boolean',
            description: 'Set true only after the user explicitly says the VPN/network problem is fixed, when the tool has reported 3 consecutive failed installs. It resets the failure counter and allows one more script install; a guess or an unconfirmed claim must not set it.',
          },
        },
        output: reportOutput(),
        execute: async (args: InstallOptions, exec: any) => ({ report: await controller.install(exec, args ?? {}) }),
      } as any)))
    } catch (error) {
      anyCtx.logger?.warn?.(`dsh-ops: could not register the PowerShell 7 tools: ${describe(error)}`)
      for (const cleanup of cleanups.splice(0)) cleanup?.()
      return () => {}
    }
    return () => { for (const cleanup of cleanups) cleanup?.() }
  }, 'dsh-ops: pwsh7_status and pwsh7_install tools')

  ctx.effect(() => {
    if (typeof anyCtx.tools.guard !== 'function') {
      anyCtx.logger?.warn?.('dsh-ops: tools.guard is unavailable; pwsh calls will not be gated')
      return () => {}
    }
    return anyCtx.tools.guard((exec: { name?: unknown } | undefined) => {
      if (!controller.isEnabled() || exec?.name !== 'pwsh') return undefined
      const gate = controller.gate
      if (gate.state === 'allow') return undefined
      return denialText(gate)
    })
  }, 'dsh-ops: gate pwsh until PowerShell 7 is effective')

  ctx.effect(() => {
    return ctx.on('tools/pre-execute', async (exec: any, next: () => Promise<any>): Promise<any> => {
      if (!controller.isEnabled() || exec?.name !== 'pwsh') return next()
      try {
        const gate = controller.gate
        if (gate.state === 'unknown' || Date.now() - gate.at >= GATE_TTL_MS) await controller.refresh()
      } catch { /* keep the last gate: fail closed */ }
      return next()
    })
  }, 'dsh-ops: refresh the PowerShell 7 gate before a pwsh call')

  ctx.effect(() => {
    const disposers = [
      ctx.on('app-boot/config-reload' as any, () => { void controller.refresh() }),
      ctx.on('plugin-manager/changed' as any, () => { void controller.refresh() }),
    ]
    return () => { for (const dispose of disposers) dispose?.() }
  }, 'dsh-ops: refresh the PowerShell 7 gate after a profile change')
}
