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
 * Coexistence model: dsh-ops behaves like one well-mannered layer in a stack.
 * Bookkeeping (owner tokens and wrapper layers) lives in a module-level
 * WeakMap keyed by the underlying service object, so a fresh Cordis tracked
 * proxy never splits the state. Every wrapper function carries a private
 * non-enumerable token. Cordis shadow proxies forward symbol properties, so a
 * layer can still recognise itself when a third party reads the method through
 * a tracked service, saves that shadow proxy and writes it back on unload.
 * Layers are never stacked twice while one of ours is exposed at the top.
 * When the last activation ends, every exposed layer is restored; layers still
 * covered by a later wrapper stay in place and go dormant: they pass addresses
 * through untouched, and once they are back on top their first call restores
 * the original method and retires them. If a third party later unloads in a
 * way that resurrects an older dormant layer while another activation is still
 * alive, that layer sees the shared owner count and resumes normalizing, so an
 * active dsh-ops keeps working regardless of unload order. The public
 * `PATCH_KEY` symbol on the service object is only a mirror that is present
 * while dsh-ops has at least one live activation; removing it never loses
 * state.
 */
import type { Context } from '../../host/types.js'

/** Mirror of the active state, present on the service object while dsh-ops is active. */
const PATCH_KEY = Symbol.for('dsh-ops.file-link-fix.patch')

/** Cordis tracked services expose the raw target under this well-known symbol. */
const ORIGINAL_KEY = Symbol.for('cordis.original')

/** Non-enumerable token carried by every wrapper function created here. */
const LAYER_MARK = Symbol('dsh-ops.file-link-fix.layer')

/** Structural slice of the sidebarRight service used by the fix. */
export interface ResourceSidebar {
  openResource(address: unknown, options?: unknown): unknown
  openResourceIn?(sessionId: unknown, address: unknown, options?: unknown): unknown
}

/** Session-scoped file resource, then one or more extra slashes, then a Windows drive path. */
const WINDOWS_DRIVE_FILE_RESOURCE = /^(dsh-resource:\/\/file\/session\/[^/?#]+\/)\/+([A-Za-z]:\/)/

type SidebarMethod = 'openResource' | 'openResourceIn'

/** How one method looked before a wrapper layer was installed. */
interface MethodSnapshot {
  /** Own property descriptor on the service object, or undefined when the method came from the prototype. */
  own: PropertyDescriptor | undefined
  /** The callable the wrapper delegates to. */
  value: unknown
}

/** One wrapper layer installed by dsh-ops. */
interface WrapperLayer {
  readonly key: SidebarMethod
  readonly token: symbol
  readonly snapshot: MethodSnapshot
  readonly wrapped: (this: unknown, ...args: unknown[]) => unknown
}

/** Shared state of every dsh-ops activation on one service object. */
interface PatchState {
  /** Live activations; empty means every layer is dormant. */
  readonly owners: Set<symbol>
  /** Layers that are still installed in the call chain and have not retired yet. */
  readonly layers: WrapperLayer[]
}

/** Authoritative bookkeeping keyed by the raw service object (never by a tracked proxy). */
const states = new WeakMap<object, PatchState>()

/** The raw service object behind a Cordis tracked proxy, or the object itself. */
function rawTarget(sidebar: ResourceSidebar): object {
  const original = Reflect.get(sidebar as object, ORIGINAL_KEY)
  return original !== null && typeof original === 'object' ? original : (sidebar as object)
}

/** State for one service object; created on first use. */
function stateFor(sidebar: ResourceSidebar): PatchState {
  const raw = rawTarget(sidebar)
  let state = states.get(raw)
  if (state === undefined) {
    state = { owners: new Set<symbol>(), layers: [] }
    states.set(raw, state)
  }
  return state
}

/** Drop the WeakMap entry once the state is completely empty, so nothing leaks. */
function releaseIfIdle(sidebar: ResourceSidebar, state: PatchState): void {
  if (state.owners.size === 0 && state.layers.length === 0) states.delete(rawTarget(sidebar))
}

/** Remove the public mirror only when it still points at our state. */
function clearMirror(sidebar: ResourceSidebar, state: PatchState): void {
  if (Reflect.get(sidebar, PATCH_KEY) === state) Reflect.deleteProperty(sidebar, PATCH_KEY)
}

/** The layer token carried by a function (directly or through a Cordis shadow proxy), if any. */
function layerTokenOf(value: unknown): symbol | undefined {
  if (typeof value !== 'function') return undefined
  const token = (value as unknown as Record<symbol, unknown>)[LAYER_MARK]
  return typeof token === 'symbol' ? token : undefined
}

/** Whether `value` is `layer`'s wrapper, possibly read back through a Cordis tracked proxy. */
function isOurLayer(value: unknown, layer: WrapperLayer): boolean {
  return value === layer.wrapped || layerTokenOf(value) === layer.token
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
    if (typeof nav.userAgent === 'string' && nav.userAgent.length > 0) return /Windows/i.test(nav.userAgent)
  }
  const proc = (globalThis as { process?: { platform?: unknown } }).process
  return proc?.platform === 'win32'
}

/**
 * Remove only the extra slash(es) between a session-scoped file resource and
 * a Windows drive path. Every other value is returned unchanged, and
 * non-Windows clients keep their addresses verbatim (a path such as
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
function readMethod(target: ResourceSidebar, key: SidebarMethod): MethodSnapshot {
  const own = Object.getOwnPropertyDescriptor(target, key)
  const value = own !== undefined && 'value' in own ? own.value : Reflect.get(target, key)
  return { own, value }
}

/**
 * The layer of ours currently exposed as the raw own property for `key`, if
 * any. A Cordis shadow proxy of our wrapper still matches through its token.
 */
function exposedLayerFor(target: ResourceSidebar, state: PatchState, key: SidebarMethod): WrapperLayer | undefined {
  const current = Object.getOwnPropertyDescriptor(target, key)
  if (current === undefined || !('value' in current)) return undefined
  return state.layers.find(layer => layer.key === key && isOurLayer(current.value, layer))
}

/**
 * Put one method back the way it was found, but only while the exposed own
 * property is still this exact layer of ours (directly or as a Cordis shadow
 * proxy). A third-party wrapper installed on top of ours (for example the
 * standalone file-link-fix plugin) must survive our disposal.
 * @returns true when the original own property (or its absence) was restored.
 */
function restoreMethod(target: ResourceSidebar, state: PatchState, layer: WrapperLayer): boolean {
  if (exposedLayerFor(target, state, layer.key) !== layer) return false
  const { own } = layer.snapshot
  if (own === undefined) {
    return Reflect.deleteProperty(target, layer.key) && Object.getOwnPropertyDescriptor(target, layer.key) === undefined
  }
  if ('value' in own) {
    if (!Reflect.set(target, layer.key, own.value)) return false
    const current = Object.getOwnPropertyDescriptor(target, layer.key)
    return current !== undefined && 'value' in current && current.value === own.value
  }
  try {
    Object.defineProperty(target, layer.key, own)
    return true
  } catch {
    return false
  }
}

/**
 * Restore every recorded layer that is currently exposed as the own property.
 * Layers still covered by a later wrapper are left alone: they keep passing
 * addresses through until they resurface.
 */
function restoreExposedLayers(sidebar: ResourceSidebar, state: PatchState): void {
  let restored = true
  while (restored) {
    restored = false
    for (let index = state.layers.length - 1; index >= 0; index--) {
      const layer = state.layers[index]
      if (exposedLayerFor(sidebar, state, layer.key) === layer && restoreMethod(sidebar, state, layer)) {
        state.layers.splice(index, 1)
        restored = true
      }
    }
  }
}

/** Retire a dormant layer that has resurfaced at the top of the chain. */
function retireExposedLayer(sidebar: ResourceSidebar, state: PatchState, layer: WrapperLayer): void {
  if (exposedLayerFor(sidebar, state, layer.key) !== layer) return
  if (!restoreMethod(sidebar, state, layer)) return
  const index = state.layers.indexOf(layer)
  if (index !== -1) state.layers.splice(index, 1)
}

/** Build one wrapper layer that shares `state` and knows how to retire itself. */
function createLayer(sidebar: ResourceSidebar, state: PatchState, key: SidebarMethod, snapshot: MethodSnapshot): WrapperLayer {
  const below = snapshot.value as (this: unknown, ...args: unknown[]) => unknown
  const token = Symbol('dsh-ops.file-link-fix.layer')
  const layer: WrapperLayer = {
    key,
    token,
    snapshot,
    wrapped(this: unknown, ...args: unknown[]): unknown {
      if (state.owners.size === 0) {
        // Dormant: the last activation ended while a later wrapper covered
        // this layer. If ours is exposed again, put the original back and
        // pass the address through untouched; never keep normalizing when
        // dsh-ops is not active.
        retireExposedLayer(sidebar, state, layer)
        restoreExposedLayers(sidebar, state)
        releaseIfIdle(sidebar, state)
        return Reflect.apply(below, this, args)
      }
      // Active: even a layer that was covered and later resurrected by a
      // third-party unload resumes normalizing, because the owner set is
      // shared by every activation on this service object.
      const addressIndex = key === 'openResource' ? 0 : 1
      const forwarded = args.slice()
      forwarded[addressIndex] = normalizeFileResourceAddress(forwarded[addressIndex], true)
      return Reflect.apply(below, this, forwarded)
    },
  }
  Object.defineProperty(layer.wrapped, LAYER_MARK, { value: token })
  return layer
}

/**
 * Install the normalizer while the optional `sidebarRight` service is
 * available. Every activation adds an owner token to the shared state of that
 * service object; when the last owner is disposed, every wrapper layer of ours
 * that is exposed at the top is restored. Layers covered by a later wrapper
 * stay in place and go dormant (they pass addresses through and retire on
 * their first call after resurfacing). A second activation reuses a layer that
 * is still exposed, so wrappers are not stacked, and installs a fresh layer
 * above whatever wraps the method otherwise. Recognition uses a private token
 * on the wrapper rather than function identity, so Cordis tracked proxies and
 * third-party save/restore cycles work.
 * @param ctx - the dsh-ops client plugin context.
 * @param windows - override for the platform check; defaults to the current client.
 */
export function installFileLinkFix(ctx: Context, windows: boolean = isWindowsClientPlatform()): void {
  if (!windows) return
  ctx.inject(['sidebarRight'], inner => {
    const sidebar = inner.get('sidebarRight' as never) as unknown as ResourceSidebar | undefined
    if (sidebar === undefined || typeof sidebar.openResource !== 'function') return
    const state = stateFor(sidebar)
    const owner = Symbol('dsh-ops.file-link-fix.owner')
    const added: WrapperLayer[] = []
    /** Undo a half-installed activation: restore our new layers and drop our owner token. */
    const rollback = (): void => {
      state.owners.delete(owner)
      for (let index = added.length - 1; index >= 0; index--) {
        const layer = added[index]
        if (restoreMethod(sidebar, state, layer)) {
          const position = state.layers.indexOf(layer)
          if (position !== -1) state.layers.splice(position, 1)
        }
      }
      added.length = 0
      if (state.owners.size === 0) clearMirror(sidebar, state)
      releaseIfIdle(sidebar, state)
    }
    const ensureLayer = (key: SidebarMethod): boolean => {
      // Reuse a layer of ours that is still exposed at the top; never stack.
      if (exposedLayerFor(sidebar, state, key) !== undefined) return true
      const snapshot = readMethod(sidebar, key)
      if (typeof snapshot.value !== 'function') return key === 'openResourceIn'
      const layer = createLayer(sidebar, state, key, snapshot)
      if (!Reflect.set(sidebar, key, layer.wrapped)) return false
      const installed = Object.getOwnPropertyDescriptor(sidebar, key)
      if (installed === undefined || !('value' in installed) || !isOurLayer(installed.value, layer)) return false
      state.layers.push(layer)
      added.push(layer)
      return true
    }
    state.owners.add(owner)
    if (!ensureLayer('openResource')) { rollback(); return }
    if (typeof sidebar.openResourceIn === 'function' && !ensureLayer('openResourceIn')) { rollback(); return }
    Reflect.set(sidebar, PATCH_KEY, state)
    inner.effect(() => () => {
      if (!state.owners.delete(owner)) return
      if (state.owners.size > 0) return
      restoreExposedLayers(sidebar, state)
      clearMirror(sidebar, state)
      releaseIfIdle(sidebar, state)
    }, 'dsh-ops: normalize Windows session file-resource addresses')
  })
}
