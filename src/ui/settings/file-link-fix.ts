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
 * Coexistence model: the wrapper behaves like one well-mannered layer in a
 * stack. Other plugins (for example the standalone file-link-fix) may wrap our
 * layer, and their teardown restores whatever they wrapped. A layer that is
 * still covered by another wrapper when the last dsh-ops activation ends stays
 * in place but goes dormant: it passes addresses through untouched and, once
 * it is back on top, puts the original method back on first use. A later
 * activation reuses a layer that is on top again and installs a fresh layer
 * over whatever currently wraps the method otherwise. The record on the
 * service object is removed as soon as no dsh-ops layer is exposed any more;
 * covered layers keep their record alive through their own closure until they
 * retire themselves.
 */
import type { Context } from '../../host/types.js'

/** Marker for the wrapper record installed on one right-sidebar service object. */
const PATCH_KEY = Symbol.for('dsh-ops.file-link-fix.patch')

/** Private brand that tells records created by this module apart from foreign values. */
const RECORD_BRAND = Symbol('dsh-ops.file-link-fix.record')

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

/** One wrapper layer installed by this record. */
interface WrapperLayer {
  readonly key: SidebarMethod
  readonly snapshot: MethodSnapshot
  readonly wrapped: (this: unknown, ...args: unknown[]) => unknown
}

/** Bookkeeping kept on the service object itself, so it survives tracked proxies. */
interface PatchRecord {
  readonly brand: typeof RECORD_BRAND
  owners: Set<symbol>
  layers: WrapperLayer[]
}

/** Whether `value` is a live record created by this module (not a foreign or corrupted value). */
function isPatchRecord(value: unknown): value is PatchRecord {
  if (value === null || typeof value !== 'object') return false
  const record = value as Partial<PatchRecord>
  if (record.brand !== RECORD_BRAND || !(record.owners instanceof Set) || !Array.isArray(record.layers)) return false
  return record.layers.every(layer => {
    if (layer === null || typeof layer !== 'object') return false
    const candidate = layer as Partial<WrapperLayer>
    return (candidate.key === 'openResource' || candidate.key === 'openResourceIn') &&
      typeof candidate.wrapped === 'function' &&
      candidate.snapshot !== null && typeof candidate.snapshot === 'object'
  })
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

/** Whether the raw own property is still the exact wrapper layer we installed. */
function isOwnWrapper(target: ResourceSidebar, key: SidebarMethod, wrapped: unknown): boolean {
  const current = Object.getOwnPropertyDescriptor(target, key)
  return current !== undefined && 'value' in current && current.value === wrapped
}

/**
 * Put one method back the way it was found, but only while the own property is
 * still our wrapper. A third-party wrapper installed on top of ours (for
 * example the standalone file-link-fix plugin) must survive our disposal.
 * @returns true when the original own property (or its absence) was restored.
 */
function restoreMethod(target: ResourceSidebar, key: SidebarMethod, snapshot: MethodSnapshot, wrapped: unknown): boolean {
  if (!isOwnWrapper(target, key, wrapped)) return false
  if (snapshot.own === undefined) {
    return Reflect.deleteProperty(target, key) && Object.getOwnPropertyDescriptor(target, key) === undefined
  }
  if ('value' in snapshot.own) {
    if (!Reflect.set(target, key, snapshot.own.value)) return false
    const current = Object.getOwnPropertyDescriptor(target, key)
    return current !== undefined && 'value' in current && current.value === snapshot.own.value
  }
  try {
    Object.defineProperty(target, key, snapshot.own)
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
function restoreExposedLayers(sidebar: ResourceSidebar, record: PatchRecord): void {
  let restored = true
  while (restored) {
    restored = false
    for (let index = record.layers.length - 1; index >= 0; index--) {
      const layer = record.layers[index]
      if (restoreMethod(sidebar, layer.key, layer.snapshot, layer.wrapped)) {
        record.layers.splice(index, 1)
        restored = true
      }
    }
  }
}

/** Whether any recorded layer is currently the exposed own property. */
function hasExposedLayer(sidebar: ResourceSidebar, record: PatchRecord): boolean {
  return record.layers.some(layer => isOwnWrapper(sidebar, layer.key, layer.wrapped))
}

/**
 * Drop the record once nothing of it is exposed any more. Remaining layers are
 * either covered by a later wrapper (and clean up on their own if they ever
 * resurface) or were removed from the chain by someone else.
 */
function dropRecordIfUnreachable(sidebar: ResourceSidebar, record: PatchRecord): void {
  if (hasExposedLayer(sidebar, record)) return
  if (Reflect.get(sidebar, PATCH_KEY) === record) Reflect.deleteProperty(sidebar, PATCH_KEY)
}

/** Build one wrapper layer that shares `record` and knows how to retire itself. */
function createLayer(sidebar: ResourceSidebar, record: PatchRecord, key: SidebarMethod, snapshot: MethodSnapshot): WrapperLayer {
  const original = snapshot.value as (this: unknown, ...args: unknown[]) => unknown
  const layer: WrapperLayer = {
    key,
    snapshot,
    wrapped(this: unknown, ...args: unknown[]): unknown {
      if (record.owners.size === 0) {
        // Dormant: the last activation ended while a later wrapper covered
        // this layer. If ours is exposed again, put the original back and
        // pass the address through untouched; never keep normalizing for a
        // plugin that is no longer active.
        if (isOwnWrapper(sidebar, key, layer.wrapped)) {
          if (restoreMethod(sidebar, key, snapshot, layer.wrapped)) {
            const index = record.layers.indexOf(layer)
            if (index !== -1) record.layers.splice(index, 1)
          }
          restoreExposedLayers(sidebar, record)
          dropRecordIfUnreachable(sidebar, record)
        }
        return Reflect.apply(original, this, args)
      }
      const addressIndex = key === 'openResource' ? 0 : 1
      const forwarded = args.slice()
      forwarded[addressIndex] = normalizeFileResourceAddress(forwarded[addressIndex], true)
      return Reflect.apply(original, this, forwarded)
    },
  }
  return layer
}

/**
 * Install the normalizer while the optional `sidebarRight` service is
 * available. Every activation adds an owner token; when the last owner is
 * disposed, every wrapper layer of ours that is exposed is restored and the
 * record is dropped once nothing of ours stays exposed. Layers covered by a
 * later wrapper stay dormant and never alter addresses again. A second
 * activation reuses layers that are still on top, so wrappers are not
 * stacked, and restoration does not rely on method identity because Cordis
 * tracked services hand out a fresh proxy per read.
 * @param ctx - the dsh-ops client plugin context.
 * @param windows - override for the platform check; defaults to the current client.
 */
export function installFileLinkFix(ctx: Context, windows: boolean = isWindowsClientPlatform()): void {
  if (!windows) return
  ctx.inject(['sidebarRight'], inner => {
    const sidebar = inner.get('sidebarRight' as never) as unknown as ResourceSidebar | undefined
    if (sidebar === undefined || typeof sidebar.openResource !== 'function') return
    const owner = Symbol('dsh-ops.file-link-fix.owner')
    const existing: unknown = Reflect.get(sidebar, PATCH_KEY)
    const record: PatchRecord = isPatchRecord(existing) ? existing : { brand: RECORD_BRAND, owners: new Set<symbol>(), layers: [] }
    const created = record !== existing
    const added: WrapperLayer[] = []
    /** Undo a half-installed activation: put back our layers and drop a record we created. */
    const rollback = (): void => {
      for (let index = added.length - 1; index >= 0; index--) {
        const layer = added[index]
        if (restoreMethod(sidebar, layer.key, layer.snapshot, layer.wrapped)) {
          const position = record.layers.indexOf(layer)
          if (position !== -1) record.layers.splice(position, 1)
        }
      }
      added.length = 0
      if (record.owners.size === 0 && Reflect.get(sidebar, PATCH_KEY) === record) Reflect.deleteProperty(sidebar, PATCH_KEY)
    }
    const ensureLayer = (key: SidebarMethod): boolean => {
      // Reuse a layer of ours that is still on top; never stack two of ours.
      if (record.layers.some(layer => layer.key === key && isOwnWrapper(sidebar, key, layer.wrapped))) return true
      // Any older layer of ours for this method that is not on top stays in the
      // record (it may still resurface when a later wrapper unloads), and a
      // fresh layer wraps whatever is currently exposed.
      const snapshot = readMethod(sidebar, key)
      if (typeof snapshot.value !== 'function') return key === 'openResourceIn'
      const layer = createLayer(sidebar, record, key, snapshot)
      if (!Reflect.set(sidebar, key, layer.wrapped) || !isOwnWrapper(sidebar, key, layer.wrapped)) return false
      record.layers.push(layer)
      added.push(layer)
      return true
    }
    if (!ensureLayer('openResource')) { rollback(); return }
    if (typeof sidebar.openResourceIn === 'function' && !ensureLayer('openResourceIn')) { rollback(); return }
    record.owners.add(owner)
    if (created && (!Reflect.set(sidebar, PATCH_KEY, record) || Reflect.get(sidebar, PATCH_KEY) !== record)) {
      record.owners.delete(owner)
      rollback()
      return
    }
    inner.effect(() => () => {
      if (!record.owners.delete(owner)) return
      if (record.owners.size > 0) return
      restoreExposedLayers(sidebar, record)
      dropRecordIfUnreachable(sidebar, record)
    }, 'dsh-ops: normalize Windows session file-resource addresses')
  })
}
