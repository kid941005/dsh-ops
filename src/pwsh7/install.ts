/** PowerShell 7 install through the Microsoft Store UI (Windows only). */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createProbeCache, describe, detect, INSTALL_TICK_MS, labelOf, MANUAL_STORE_STEPS, RECHECK_ATTEMPTS, RECHECK_DELAY_MS, STORE_PRODUCT_ID, STORE_UI_LOAD_TIMEOUT_MS } from './runtime.js'
import type { Detection, Pwsh7Mount } from './runtime.js'

export const STORE_UI_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
try {
  Add-Type -AssemblyName System.Windows.Forms
  $noticeText = "dsh-win-pwsh7 即将打开 Microsoft Store，并自动点击 PowerShell 7 的「安装」。" + [Environment]::NewLine + [Environment]::NewLine + "请不要关闭弹出的商店窗口；关闭会导致安装中断。" + [Environment]::NewLine + [Environment]::NewLine + "如果当前开启了 VPN，请先点「取消」，断开 VPN、完全退出并重启 Microsoft Store 后重试。"
  $notice = [System.Windows.Forms.MessageBox]::Show(
    $noticeText,
    "dsh-win-pwsh7",
    [System.Windows.Forms.MessageBoxButtons]::OKCancel,
    [System.Windows.Forms.MessageBoxIcon]::Information)
  if ($notice -ne [System.Windows.Forms.DialogResult]::OK) {
    "STORE_UI_CANCELLED"
    exit 5
  }
} catch {
  # No interactive desktop: continue straight to the Store page; the caller still reports the failure.
}
try { Start-Process 'ms-windows-store://pdp/?ProductId=${STORE_PRODUCT_ID}' } catch {
  "STORE_UI_START_FAILED: $($_.Exception.Message)"
  exit 4
}
$deadline = (Get-Date).AddSeconds(${Math.max(5, Math.round(STORE_UI_LOAD_TIMEOUT_MS / 1000))})
$matched = $null
while ((Get-Date) -lt $deadline -and $null -eq $matched) {
  Start-Sleep -Seconds 1
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $windowCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Window)
  $windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $windowCondition)
  foreach ($window in $windows) {
    try { $windowName = $window.Current.Name } catch { continue }
    if ($windowName -notmatch 'Store|商店') { continue }
    $buttonCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
    $buttons = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $buttonCondition)
    foreach ($button in $buttons) {
      try { $buttonName = $button.Current.Name } catch { continue }
      if ([string]::IsNullOrWhiteSpace($buttonName)) { continue }
      if ($buttonName -match '^(?:安装|获取|Install|Get|更新|Update|购买|Buy)') {
        $matched = $button
        break
      }
    }
    if ($null -ne $matched) { break }
  }
}
if ($null -eq $matched) { 'STORE_UI_NOT_FOUND'; exit 2 }
try {
  $pattern = $matched.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
  $pattern.Invoke()
  "STORE_UI_CLICKED: $($matched.Current.Name)"
  exit 0
} catch {
  try {
    $pattern = $matched.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern)
    $pattern.DoDefaultAction()
    "STORE_UI_CLICKED_LEGACY: $($matched.Current.Name)"
    exit 0
  } catch {
    "STORE_UI_CLICK_FAILED: $($_.Exception.Message)"
    exit 3
  }
`

export interface StreamText { text: string; nextOffset: number; lossy: boolean }
export interface StoreUiHandle {
  done: Promise<{ exitCode: number | null }>
  terminate(): void
  collected: { stdout: { readFrom(offset: number): StreamText }; stderr: { readFrom(offset: number): StreamText } }
  directory: string
}

function collector(): { readFrom(offset: number): StreamText; push(chunk: Buffer): void } {
  let text = ''
  return { readFrom(offset: number) { const from = Math.max(0, Math.min(offset, text.length)); return { text: text.slice(from), nextOffset: text.length, lossy: false } }, push(chunk: Buffer) { text += chunk.toString('utf8') } }
}

export function spawnStoreUi(): StoreUiHandle {
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ops-pwsh7-store-ui-'))
  const scriptPath = path.join(directory, 'install.ps1')
  fs.writeFileSync(scriptPath, `\uFEFF${STORE_UI_SCRIPT}`, 'utf8')
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) { fs.rmSync(directory, { recursive: true, force: true }); throw error }
  const stdout = collector(), stderr = collector()
  child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))
  const done = new Promise<{ exitCode: number | null }>((resolve) => {
    let settled = false
    const finish = (exitCode: number | null) => { if (settled) return; settled = true; resolve({ exitCode }) }
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code))
  })
  return { done, collected: { stdout, stderr }, directory,
    terminate() { try { child.kill() } catch { /* best effort */ } } }
}

function cleanupStoreUi(handle: StoreUiHandle | undefined): void {
  try { if (handle !== undefined) fs.rmSync(handle.directory, { recursive: true, force: true }) } catch { /* best effort */ }
}

function resetInstallFailures(mount: Pwsh7Mount): void { mount.state.installFailures = 0 }
function recordInstallFailure(mount: Pwsh7Mount): void { mount.state.installFailures = Math.min(99, (mount.state.installFailures ?? 0) + 1) }

function circuitBreakerReport(): string {
  return [
    'Install not started: 3 consecutive script installs have failed. Stop retrying and stop asking the same question.',
    'First ask the user: is a VPN active? If yes, ask them to disconnect it, fully quit and restart Microsoft Store.',
    'Ask them to check the network — especially the VPN — and reply explicitly when it is fixed.',
    'Only after that explicit reply, call pwsh7_install with userConfirmedFixed: true and vpnOffConfirmed: true. Do not pass userConfirmedFixed on a guess or an unconfirmed claim.',
    `Manual install: ${MANUAL_STORE_STEPS}. A manual Store install is detected automatically; no pwshPath pin is needed.`,
  ].join(' ')
}

export interface InstallOptions { vpnOffConfirmed?: boolean; userConfirmedFixed?: boolean }

async function awaitRuntime(ctx: any, mount: Pwsh7Mount, job: any, isCancelled: () => boolean): Promise<Detection> {
  const before = await detect(mount.overridePath, mount.env, createProbeCache())
  for (let attempt = 1; attempt <= RECHECK_ATTEMPTS; attempt += 1) {
    if (isCancelled()) return before
    job?.updateProgress?.(`Store click sent; re-checking whether the install lands anyway (${attempt}/${RECHECK_ATTEMPTS})`)
    await new Promise(resolve => { const timer = setTimeout(resolve, RECHECK_DELAY_MS); timer.unref?.() })
    if (isCancelled()) return before
    const next = await detect(mount.overridePath, mount.env, createProbeCache())
    if (next.chosen !== undefined) return next
  }
  return before
}

function storeUiJobSpec(ctx: any, mount: Pwsh7Mount, exec: any): any {
  let handle: StoreUiHandle | undefined
  const startedAt = Date.now()
  const elapsed = () => `${Math.max(1, Math.round((Date.now() - startedAt) / 1000))}s`
  return {
    kind: 'pwsh7', label: 'PowerShell 7 install (Microsoft Store UI)',
    ...(exec?.agent?.id === undefined ? {} : { owner: exec.agent.id }),
    output: [
      { channel: 'stdout', read: (from: number) => handle?.collected.stdout.readFrom(from) ?? { text: '', nextOffset: from, lossy: false } },
      { channel: 'stderr', read: (from: number) => handle?.collected.stderr.readFrom(from) ?? { text: '', nextOffset: from, lossy: false } },
    ],
    run(job: any) {
      try { handle = spawnStoreUi() } catch (error) {
        const detail = `could not open Microsoft Store: ${describe(error)}`
        recordInstallFailure(mount)
        job?.updateProgress?.(detail)
        job?.append?.(`${detail}\n`)
        return { cancel() {}, done: Promise.resolve({ status: 'failed', detail, result: detail }) }
      }
      const active = handle
      let cancelled = false
      const progress = () => job?.updateProgress?.(`opening the Microsoft Store page and clicking Install — ${elapsed()}`)
      const timer = setInterval(progress, INSTALL_TICK_MS)
      timer.unref?.()
      progress()
      return {
        cancel() { cancelled = true; clearInterval(timer); active.terminate() },
        done: (async () => {
          try {
            const outcome = await active.done
            cleanupStoreUi(active)
            clearInterval(timer)
            if (cancelled) {
              const detail = 'the Store UI install was cancelled'
              job?.append?.(`\n${detail}\n`)
              return { status: 'failed', detail, result: detail }
            }
            const text = active.collected.stdout.readFrom(0).text
            const clicked = /STORE_UI_CLICKED(?:_LEGACY)?:/u.test(text)
            const after = clicked ? await awaitRuntime(ctx, mount, job, () => cancelled) : { chosen: undefined }
            const installed = after.chosen !== undefined
            let verdict: string[]
            if (!clicked) {
              recordInstallFailure(mount)
              const reason = outcome.exitCode === 2 ? 'the Microsoft Store page did not load, or its Install button was not found'
                : outcome.exitCode === 5 ? 'the install was cancelled at the Store notice'
                : outcome.exitCode === 3 ? 'the Store page was found, but its Install button could not be invoked'
                : outcome.exitCode === 4 ? 'the Microsoft Store page could not be opened'
                : `the Store UI script exited with code ${outcome.exitCode}`
              verdict = [`${reason}.`, 'First ask the user: is a VPN active? If yes, have them disconnect it, fully quit and restart Microsoft Store, then retry. Do not start another install until they answer.', `Manual install: ${MANUAL_STORE_STEPS}.`]
            } else if (installed) {
              resetInstallFailures(mount)
              verdict = [`PowerShell ${after.chosen?.version} is now installed (${after.chosen?.path}, ${after.chosen === undefined ? '' : labelOf(after.chosen)}); the pwsh tool is ready.`]
            } else {
              verdict = ['The Store page opened and Install was clicked. Microsoft Store is downloading/installing in the background.', 'Do not retry; poll pwsh7_status until it reports PowerShell 7.', 'If it stays Queued, open Microsoft Store → Downloads/Library and pause/resume the PowerShell entry; if the page was opened under a VPN, disconnect it and restart Microsoft Store.', `Manual install: ${MANUAL_STORE_STEPS}.`]
            }
            mount.state.gate.at = 0
            job?.append?.(`\n${verdict.join('\n')}\n`)
            return { status: clicked ? 'completed' : 'failed', detail: clicked ? 'Microsoft Store Install clicked' : verdict[0], result: verdict.join('\n') }
          } catch (error) {
            clearInterval(timer)
            recordInstallFailure(mount)
            const detail = `the Store UI install failed: ${describe(error)}`
            job?.append?.(`\n${detail}\n`)
            return { status: 'failed', detail, result: detail }
          }
        })(),
      }
    },
  }
}

async function startStoreUiInstall(ctx: any, mount: Pwsh7Mount, exec: any): Promise<string> {
  const jobs = ctx.get?.('jobs')
  if (jobs === undefined || typeof jobs.start !== 'function') {
    let handle: StoreUiHandle
    try { handle = spawnStoreUi() } catch (error) {
      recordInstallFailure(mount)
      return `Could not open Microsoft Store: ${describe(error)}. Manual install: ${MANUAL_STORE_STEPS}.`
    }
    await handle.done
    cleanupStoreUi(handle)
    const clicked = /STORE_UI_CLICKED(?:_LEGACY)?:/u.test(handle.collected.stdout.readFrom(0).text)
    if (!clicked) {
      recordInstallFailure(mount)
      return ['The Microsoft Store page did not expose an Install button.', 'First ask the user: is a VPN active? If yes, have them disconnect it, fully quit and restart Microsoft Store, then retry.', `Manual install: ${MANUAL_STORE_STEPS}.`].join(' ')
    }
    return ['Microsoft Store opened and Install was clicked; the Store is downloading/installing in the background.', 'Poll pwsh7_status until it reports PowerShell 7.', `Manual install: ${MANUAL_STORE_STEPS}.`].join(' ')
  }
  let id: string
  try { id = jobs.start(storeUiJobSpec(ctx, mount, exec)) } catch (error) {
    return [`The job registry refused to start the Store UI install (${describe(error)}).`, `Manual install: ${MANUAL_STORE_STEPS}.`].join(' ')
  }
  return [
    `Opening Microsoft Store and clicking Install for PowerShell 7 in the background as job ${id}.`,
    'A Microsoft Store window will open after a short notice. Leave it open — the script clicks Install; closing it aborts the install.',
    'This is the same Store product page and Install button a human would use.',
    'Read progress in 30-second rounds: job_output(wait:true, timeout_ms:30000), then job_list; a wait aborted is not a failure.',
    'If the page does not load, disconnect any VPN, fully quit and restart Microsoft Store, then retry.',
    `Manual install: ${MANUAL_STORE_STEPS}.`,
  ].join(' ')
}

export async function runInstall(ctx: any, mount: Pwsh7Mount, exec: any, options: InstallOptions = {}): Promise<string> {
  const before = await detect(mount.overridePath, mount.env, createProbeCache())
  if (before.chosen !== undefined) {
    resetInstallFailures(mount)
    return `PowerShell ${before.chosen.version} is already in place (${before.chosen.path}, ${labelOf(before.chosen)}); nothing to install.`
  }
  if (mount.state.installFailures >= 3 && options.userConfirmedFixed !== true) return circuitBreakerReport()
  if (options.vpnOffConfirmed !== true) {
    return [
      'Install not started. First ask the user: is a VPN active on this machine?',
      'If yes, ask them to disconnect it, fully quit and restart Microsoft Store, then retry.',
      'When the user confirms the VPN is off, call pwsh7_install again with vpnOffConfirmed: true.',
      'Tell the user that a Microsoft Store window will open and the script will click Install — do not close that window; closing it aborts the install.',
      `Manual install: ${MANUAL_STORE_STEPS}.`,
    ].join(' ')
  }
  if (options.userConfirmedFixed === true) resetInstallFailures(mount)
  return startStoreUiInstall(ctx, mount, exec)
}
