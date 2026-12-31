/**
 * Normalize Windows session file-resource addresses at the right-sidebar
 * boundary.
 *
 * DSH may hand the sidebar an address with an extra slash before a Windows
 * drive letter (`.../session/<id>//D:/file.ts`), which the host then resolves
 * as a path under the current drive root instead of the file itself. The fix
 * is adapted from xiaoneil's file-link-fix (MIT); only the address passed to
 * the preview controller changes. The stored message, session log, files and
 * URL query/fragment stay untouched.
 *
 * Coexistence model: dsh-ops behaves like one well-mannered wrapper in a
 * stack. Bookkeeping lives in a module-level WeakMap keyed by the underlying
 * service object, so a fresh Cordis tracked proxy never splits the state.
 * Every activation adds an owner token; while any owner is alive the wrapper
 * normalizes addresses, and when the last owner is disposed the wrapper is
 * removed only if it is still the exact function exposed on the service.
 * A third-party wrapper installed on top of ours is therefore never removed:
 * our layer stays underneath, passes addresses through untouched (dormant),
 * and retires on its first call after it resurfaces at the top while no
 * activation is alive. Recognition uses exact function identity only, so a
 * third-party proxy around our wrapper is never mistaken for our own layer.
 * Two situations are outside what a wrapper can observe: another plugin that
 * unconditionally overwrites the method while dsh-ops is active (our layer is
 * simply removed from the chain until the next activation), and another
 * plugin whose own unload writes back whatever it saw when it loaded (we
 * restore what we found beneath us, without knowing that plugin's lifecycle).
 */
import type { Context } from '../../host/types.js'

/** Structural slice of the sidebarRight service used by the fix. */
export interface ResourceSidebar {
  openResource(address: unknown, options?: unknown): unknown
  openResourceIn?(sessionId: unknown, address: unknown, options?: unknown): unknown
}

/** Inputs that decide whether the fix applies. */
export interface FileLinkFixOptions {
  /**
   * Operating system of the host process (Node's `process.platform`). The
   * address is resolved by the host file system, so the host decides whether a
   * leading slash before a drive letter is an artifact. When absent, the
   * client platform is used as a fallback.
   */
  platform?: string
}

/** Cordis tracked services expose the raw target under this well-known symbol. */
const ORIGINAL_KEY = Symbol.for('cordis.original')

/** Session-scoped file resource, then one or more extra slashes, then a Windows drive path. */
const WINDOWS_DRIVE_FILE_RESOURCE = /^(dsh-resource:\/\/file\/session\/[^/?#]+\/)\/+([A-Za-z]:\/)/

type SidebarMethod = 'openResource' | 'openResourceIn'
const METHODS: readonly SidebarMethod[] = ['openResource', 'openResourceIn']

/** How one method looked before a wrapper layer was installed. */
interface MethodSnapshot {
  /** Own data property descriptor on the service object, or undefined when the method came from the prototype. */
  own: PropertyDescriptor | undefined
  /** The callable the wrapper delegates to. */
  value: unknown
}

/** One wrapper layer installed by dsh-ops. */
interface WrapperLayer {
  readonly raw: object
  readonly key: SidebarMethod
  readonly snapshot: MethodSnapshot
  readonly wrapped: (this: unknown, ...args: unknown[]) => unknown
}

/** Shared state of every dsh-ops activation on one service object. */
interface PatchState {
  /** Live activations; empty means every layer is dormant. */
  readonly owners: Set<symbol>
  /** The layer currently installed by dsh-ops for each method, if any. */
  readonly layers: Partial<Record<SidebarMethod, WrapperLayer>>
}

/** Authoritative bookkeeping keyed by the raw service object (never by a tracked proxy). */
const states = new WeakMap<object, PatchState>()

/**
 * Our own wrapper functions, mapped to the layer that created them. This is
 * how a dormant layer that resurfaced while dsh-ops was inactive is recognised
 * and adopted by the next activation instead of being wrapped a second time.
 * A third-party Proxy around one of our wrappers is a different function
 * object and is therefore never in this table.
 */
const ownLayers = new WeakMap<object, WrapperLayer>()

/** The raw service object behind a Cordis tracked proxy, or the object itself. */
function rawTarget(sidebar: ResourceSidebar): object {
  let original: unknown
  try { original = Reflect.get(sidebar as object, ORIGINAL_KEY) } catch { original = undefined }
  return original !== null && typeof original === 'object' ? original : (sidebar as object)
}

/** State for one service object; created on first use. */
function stateFor(raw: object): PatchState {
  let state = states.get(raw)
  if (state === undefined) {
    state = { owners: new Set<symbol>(), layers: {} }
    states.set(raw, state)
  }
  return state
}

/**
 * Forget layers that are no longer the exposed own property while no
 * activation is alive. A covered layer stays in the call chain through its
 * own closure and retires itself when it resurfaces; the shared state does
 * not need to remember it, so nothing accumulates across activations.
 */
function pruneDormant(raw: object, state: PatchState): void {
  if (state.owners.size > 0) return
  for (const key of METHODS) {
    const layer = state.layers[key]
    if (layer !== undefined && !isExposed(raw, layer)) delete state.layers[key]
  }
}

/**
 * Whether the client bundle is running on Windows. The browser platform is
 * authoritative; the user agent and Node's `process.platform` are fallbacks
 * for hosts and tests where `navigator.platform` is empty.
 */
export function isWindowsClientPlatform(): boolean {
  const nav = (globalThis as { navigator?: { platform?: unknown; userAgent?: unknown } }).navigator
  if (nav !== undefined && nav !== null) {
    if (typeof nav.platform === 'string' && nav.platform.length > 0) return /^win/i.test(nav.platform)
    if (typeof nav.userAgent === 'string' && /Windows/i.test(nav.userAgent)) return true
  }
  const proc = (globalThis as { process?: { platform?: unknown } }).process
  return proc?.platform === 'win32'
}

/**
 * Remove only the extra slash(es) between a session-scoped file resource and
 * a Windows drive path. Every other value is returned unchanged, and
 * non-Windows hosts keep their addresses verbatim (a path such as
 * `/D:/repo/a.ts` is legitimate on POSIX).
 * @param address - resource address handed to the sidebar controller.
 * @param windows - override for the platform check; defaults to the current client.
 * @returns the normalized address, or the original value when it is not a
 * Windows drive file-resource address.
 */
export function normalizeFileResourceAddress(address: unknown, windows: boolean = isWindowsClientPlatform()): unknown {
  if (!windows || typeof address !== 'string') return address
  return address.replace(WINDOWS_DRIVE_FILE_RESOURCE, '$1$2')
}

/** Read a method and remember whether it was an own property of the service object. */
function readMethod(target: object, key: SidebarMethod): MethodSnapshot {
  const own = Object.getOwnPropertyDescriptor(target, key)
  const value = own !== undefined && 'value' in own ? own.value : Reflect.get(target, key)
  return { own, value }
}

/**
 * Whether `key` resolves to a writable data property, so that assigning a
 * wrapper creates an own data property that can later be restored exactly.
 * Accessors and read-only properties are refused: a setter may write into a
 * backing store this module could not put back, and a read-only slot cannot
 * hold the wrapper at all.
 */
function isWritableDataProperty(target: object, key: SidebarMethod): boolean {
  let current: object | null = target
  while (current !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(current, key)
    if (descriptor !== undefined) return 'value' in descriptor && descriptor.writable === true
    current = Object.getPrototypeOf(current)
  }
  return true
}

/** Whether `layer`'s wrapper is still the exact own property exposed on the raw service object. */
function isExposed(raw: object, layer: WrapperLayer): boolean {
  const current = Object.getOwnPropertyDescriptor(raw, layer.key)
  return current !== undefined && 'value' in current && current.value === layer.wrapped
}

/**
 * Put one method back the way it was found, but only while the exposed own
 * property is still this exact wrapper. A third-party wrapper installed on top
 * of ours (for example the standalone file-link-fix plugin) must survive our
 * disposal, so anything that is not our own function is left alone.
 * @returns true when the original own property (or its absence) was restored.
 */
function restoreMethod(raw: object, layer: WrapperLayer): boolean {
  if (!isExposed(raw, layer)) return false
  const { own } = layer.snapshot
  try {
    if (own === undefined) {
      return Reflect.deleteProperty(raw, layer.key) && Object.getOwnPropertyDescriptor(raw, layer.key) === undefined
    }
    Object.defineProperty(raw, layer.key, own)
    const current = Object.getOwnPropertyDescriptor(raw, layer.key)
    return current !== undefined && 'value' in current && current.value === own.value
  } catch {
    return false
  }
}

/** Build one wrapper layer that shares `state` and knows how to retire itself. */
function createLayer(raw: object, state: PatchState, key: SidebarMethod, snapshot: MethodSnapshot): WrapperLayer {
  const original = snapshot.value as (this: unknown, ...args: unknown[]) => unknown
  const addressIndex = key === 'openResource' ? 0 : 1
  const layer: WrapperLayer = {
    raw,
    key,
    snapshot,
    wrapped(this: unknown, ...args: unknown[]): unknown {
      if (state.owners.size === 0) {
        // Dormant: the last activation ended while another wrapper covered
        // this layer. If ours is exposed again, put the original method back
        // and retire; never keep normalizing when dsh-ops is not active.
        if (isExposed(raw, layer) && restoreMethod(raw, layer)) {
          if (state.layers[key] === layer) delete state.layers[key]
        }
        pruneDormant(raw, state)
        return Reflect.apply(original, this, args)
      }
      // Active: liveness follows the shared owner count, so a layer that a
      // third party resurrected from underneath resumes normalizing.
      const forwarded = args.slice()
      if (addressIndex < forwarded.length) forwarded[addressIndex] = normalizeFileResourceAddress(forwarded[addressIndex], true)
      return Reflect.apply(original, this, forwarded)
    },
  }
  ownLayers.set(layer.wrapped as unknown as object, layer)
  return layer
}

/**
 * Install the normalizer while the optional `sidebarRight` service is
 * available. Every activation adds an owner token to the shared state of that
 * service object; when the last owner is disposed, every wrapper layer of ours
 * that is still exposed at the top is restored. Layers covered by a later
 * wrapper stay in place and go dormant (they pass addresses through and retire
 * on their first call after resurfacing while dsh-ops is inactive). A second
 * activation reuses a layer that is still exposed, so wrappers are not stacked,
 * and installs a fresh layer above whatever wraps the method otherwise.
 * Installation is transactional: if either method cannot be wrapped, the
 * layers installed by this activation are rolled back and no owner token is
 * left behind.
 * @param ctx - the dsh-ops client plugin context.
 * @param options - platform inputs; defaults to the client platform.
 */
export function installFileLinkFix(ctx: Context, options: FileLinkFixOptions = {}): void {
  const windows = options.platform === undefined ? isWindowsClientPlatform() : options.platform === 'win32'
  if (!windows) return
  ctx.inject(['sidebarRight'], inner => {
    const sidebar = inner.get('sidebarRight' as never) as unknown as ResourceSidebar | undefined
    if (sidebar === undefined || typeof sidebar.openResource !== 'function') return
    const raw = rawTarget(sidebar)
    const state = stateFor(raw)
    const owner = Symbol('dsh-ops.file-link-fix.owner')
    const added: WrapperLayer[] = []
    /** Undo a half-installed activation: restore our new layers and drop our owner token. */
    const rollback = (): void => {
      state.owners.delete(owner)
      for (const layer of added) {
        if (state.layers[layer.key] === layer) delete state.layers[layer.key]
        restoreMethod(raw, layer)
      }
      added.length = 0
      if (state.owners.size === 0) {
        for (const key of METHODS) {
          const layer = state.layers[key]
          if (layer !== undefined && restoreMethod(raw, layer)) delete state.layers[key]
        }
        pruneDormant(raw, state)
      }
    }
    const ensureLayer = (key: SidebarMethod): boolean => {
      // Reuse a layer of ours that is still exposed at the top; never stack.
      const current = state.layers[key]
      if (current !== undefined && isExposed(raw, current)) return true
      const snapshot = readMethod(raw, key)
      if (typeof snapshot.value !== 'function') return key === 'openResourceIn'
      // A dormant layer of ours that resurfaced while dsh-ops was inactive is
      // adopted as-is: wrapping it again would stack one more layer per cycle.
      if (typeof snapshot.value === 'function') {
        const adopted = ownLayers.get(snapshot.value as object)
        if (adopted !== undefined && adopted.raw === raw && adopted.key === key) {
          state.layers[key] = adopted
          return true
        }
      }
      if (!isWritableDataProperty(raw, key)) return false
      const layer = createLayer(raw, state, key, snapshot)
      if (!Reflect.set(raw, key, layer.wrapped)) return false
      if (!isExposed(raw, layer)) return false
      state.layers[key] = layer
      added.push(layer)
      return true
    }
    try {
      state.owners.add(owner)
      if (!ensureLayer('openResource')) { rollback(); return }
      if (typeof Reflect.get(raw, 'openResourceIn') === 'function' && !ensureLayer('openResourceIn')) { rollback(); return }
      inner.effect(() => () => {
        if (!state.owners.delete(owner)) return
        if (state.owners.size > 0) return
        for (const key of METHODS) {
          const layer = state.layers[key]
          if (layer !== undefined && restoreMethod(raw, layer)) delete state.layers[key]
        }
        pruneDormant(raw, state)
      }, 'dsh-ops: normalize Windows session file-resource addresses')
    } catch (error) {
      rollback()
      throw error
    }
  })
}
