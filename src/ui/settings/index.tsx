import { CatalogReminder, type SessionList } from './catalog-reminder.js'
import { installFileLinkFix } from './file-link-fix.js'
import type { Context, PluginDetailProps } from '../../host/types.js'
import type {} from '../../host/types.js'
import { RUNTIME_REMOTE } from '../../settings/runtime-contract.js'
import type { BashSource, RuntimeAction, RuntimeRemote } from '../../settings/runtime-contract.js'
import { en, zh } from './locales.js'
import type { Translator } from './locales.js'
import { RowSettings } from './row-settings.js'
import { DiagnosticsSection, hasStatus } from './detail.js'
import { WizardCard } from './wizard.js'
import type { SettingsProps } from './forms.js'
import { ROW_ID } from './row-schema.js'

/** The slice of the host's remote gateway this half needs. */
interface RemoteHost {
  readonly opsSettings?: RuntimeRemote
  $mount(remote: typeof RUNTIME_REMOTE): Promise<unknown>
}

export const name = 'dsh-ops-settings'
export const inject = ['slots', 'locale', 'remote']
export async function apply(ctx: Context): Promise<void> {
  let disposed = false
  ctx.effect(() => () => { disposed = true }, 'dsh-ops: stop late file-link installation')
  ctx.effect(() => ctx.locale.register('dshOps', { en, zh }), 'dsh-ops: settings dictionaries')
  // Reach the remote through the service object, not through `ctx.remote.*`: the
  // dotted property is traced and only readable from a context that injects that
  // service, which a render callback is not.
  const remote = ctx.get('remote') as unknown as RemoteHost
  // A missing remote must not blank the page: configuration still works, and the
  // status card reports the failure instead of pretending the runtime is fine.
  let mountError: string | undefined
  try { await remote.$mount(RUNTIME_REMOTE) } catch (error) { mountError = error instanceof Error ? error.message : String(error) }
  // Resolve the namespace once, here: `remote.opsSettings` is traced, so it may
  // only be read from this context. A render callback is not this context, and a
  // lazy read there is exactly what used to crash the status card.
  // The client-side service key is `remote:<namespace>` (Cordis 4.3 associated keys), and the namespace is
  // the one the mounted descriptors declare (`RUNTIME_DESCRIPTORS` entries carry
  // `namespace: 'opsSettings'`), not the package name: `RUNTIME_REMOTE.package`
  // is `dsh-ops`, which names the Remote contribution, never a service key. So
  // `remote:opsSettings` is the only key that can answer, and the former
  // package-named fallback was dead code — removed.
  const lookup = (): RuntimeRemote | undefined => ctx.get('remote:opsSettings') as RuntimeRemote | undefined
  let mounted: RuntimeRemote | undefined
  try { mounted = lookup() } catch { mounted = undefined }
  // The components already treat a thrown call as a reported failure, so the
  // fallback throws rather than inventing a remote error envelope.
  const reason = mounted === undefined
    ? `dsh-ops: the opsSettings remote is unavailable${mountError === undefined ? '' : `: ${mountError}`}`
    : ''
  const miss = async (): Promise<never> => { throw new Error(reason) }
  const api: RuntimeRemote = mounted ?? { hostPlatform: miss, snapshot: miss, plan: miss, select: miss, installProgress: miss, execute: miss, applyDefaultPreset: miss, restoreConfig: miss,
    maintain: miss, wizardTarget: miss, wizardModels: miss, wizardRun: miss, wizardApply: miss, wizardRemember: miss, wizardPins: miss, wizardSetPins: miss,
    pwsh7Status: miss, pwsh7Report: miss }
  function Configuration(props: SettingsProps) {
    return <RowSettings {...props} api={api} />
  }
  function Diagnostics(props: PluginDetailProps & { t: Translator }) {
    return <DiagnosticsSection {...props} api={api} />
  }
  ctx.slots.inject('conversation.hero.options', function* () {
    const sessions = ctx.get('sessions') as { list?: SessionList } | undefined
    const list = sessions?.list
    if (!list || !mounted) return
    yield ctx.slots.register({ name: 'conversation.hero.options', id: 'dsh-ops.catalog', locale: 'dshOps',
      inject: (id: string) => ({ catalogSessionId: id }) },
      (props: { catalogSessionId: string; t: Translator }) =>
        <CatalogReminder sessionId={props.catalogSessionId} t={props.t} list={list} api={api} />)
  })
  function Wizard(props: PluginDetailProps & { t: Translator }) {
    // The slot is mounted for every plugin's detail page, and a disabled row publishes
    // no directory to fill: the card stays on pages where its write would be read.
    if (!hasStatus(props.subject)) return null
    const enabled = props.subject.kind === 'bundle' ? props.subject.pkg.enabled
      : props.subject.kind === 'row' ? props.subject.row.enabled : false
    return enabled ? <WizardCard t={props.t} api={api} /> : null
  }
  // The page's chrome travels as the bundle's own `meta().stylesheets` record:
  // the Host's renderer installs it with the module record and removes it when
  // the module is disabled or replaced, so nothing here may touch `document.head`.
  // One page for the one row the bundle inserts. The row carries the whole
  // configuration, so a saved row override still opens this page.
  ctx.slots.inject('plugins.row.config', function* () {
    yield ctx.slots.register({ name: 'plugins.row.config', key: `${ROW_ID}#${ROW_ID}`, locale: 'dshOps' },
      (props: SettingsProps) => props.view === 'summary'
        ? <>{props.t('rowSummary')}</>
        : <Configuration {...props} />)
  })
  // The status card reports the Host runtime; a row without runtime facts renders
  // nothing, and a disabled bundle or row renders nothing either. Configuration
  // stays on the row's own page, which is the one native slot that hands a page a
  // writable form for this row; the bundle page only carries this card.
  ctx.slots.inject('plugins.detail.section', function* () {
    yield ctx.slots.register({ name: 'plugins.detail.section', id: 'dsh-ops.diagnostics', order: 50, locale: 'dshOps' },
      Diagnostics)
    yield ctx.slots.register({ name: 'plugins.detail.section', id: 'dsh-ops.wizard', order: 60, locale: 'dshOps' },
      Wizard)
  })
  // Windows session file links may arrive with an extra slash before the drive
  // letter; normalize them at the right-sidebar boundary when that service is
  // present. Registration is optional, so hosts without it keep working.
  // File-resource addresses are resolved by the Host file system, so the Host's
  // platform decides whether Windows normalization applies; the client platform
  // is only a fallback when the Host cannot answer. The answer is requested
  // after every slot is registered, so a slow or stuck Host RPC can never delay
  // the settings UI or the plugin's own disposal.
  void resolveHostPlatform(mounted).then(hostPlatform => {
    if (disposed) return
    try {
      installFileLinkFix(ctx, hostPlatform === undefined ? {} : { platform: hostPlatform })
    } catch {
      // The fix is best-effort: a host whose sidebarRight cannot be wrapped
      // must not break the settings client that is already mounted.
    }
  })
}

/**
 * Ask the Host for its own platform without ever rejecting. The property read
 * is inside the try as well: a remote namespace that is half torn down can
 * throw from a getter, and that must fall back to the client platform instead
 * of failing the whole settings plugin.
 * @param mounted - the resolved opsSettings remote, if any.
 * @returns the Host platform, or undefined when the Host cannot answer.
 */
async function resolveHostPlatform(mounted: RuntimeRemote | undefined): Promise<string | undefined> {
  try {
    const method = mounted?.hostPlatform
    if (typeof method !== 'function') return undefined
    const answer = await method.call(mounted)
    return answer.ok ? answer.value : undefined
  } catch {
    return undefined
  }
}
