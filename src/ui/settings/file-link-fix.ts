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
 */
import type { Context } from '../../host/types.js'

/** Marker for the wrapper record installed on one right-sidebar service object. */
const PATCH_KEY = Symbol.for('dsh-ops.file-link-fix.patch')

/** Structural slice of the sidebarRight service used by the fix. */
export interface ResourceSidebar {
  openResource(address: unknown, options?: unknown): unknown
  openResourceIn?(sessionId: unknown, address: unknown, options?: unknown): unknown
}

/** Session-scoped file resource, then one or more extra slashes, then a Windows drive path. */
const WINDOWS_DRIVE_FILE_RESOURCE = /^(dsh-resource:\/\/file\/session\/[^/?#]+\/)\/+([A-Za-z]:\/)/

type SidebarMethod = 'openResource' | 'openResourceIn'

/** How one method looked before the wrapper was installed. */
interface MethodSnapshot {
  /** Own property descriptor on the service object, or undefined when the method came from the prototype. */
  own: PropertyDescriptor | undefined
  /** The callable the wrapper delegates to. */
  value: unknown
}

/** Bookkeeping kept on the service object itself, so it survives tracked proxies. */
interface PatchRecord {
  owners: Set<symbol>
  openResource: MethodSnapshot
  openResourceIn: MethodSnapshot | undefined
  wrappedOpenResource: ResourceSidebar['openResource']
  wrappedOpenResourceIn: ResourceSidebar['openResourceIn']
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

/** Whether the raw own property is still the exact wrapper this record installed. */
function isOwnWrapper(target: ResourceSidebar, key: SidebarMethod, wrapped: unknown): boolean {
  const current = Object.getOwnPropertyDescriptor(target, key)
  return current !== undefined && 'value' in current && current.value === wrapped
}

/**
 * Put one method back the way it was found, but only while the own property is
 * still our wrapper. A third-party wrapper installed on top of ours (for
 * example the standalone file-link-fix plugin) must survive our disposal.
 * @returns true when nothing is left on top of our wrapper, so the record can go.
 */
function restoreMethod(target: ResourceSidebar, key: SidebarMethod, snapshot: MethodSnapshot, wrapped: unknown): boolean {
  if (!isOwnWrapper(target, key, wrapped)) return false
  if (snapshot.own === undefined) return Reflect.deleteProperty(target, key)
  if ('value' in snapshot.own) return Reflect.set(target, key, snapshot.own.value)
  try {
    Object.defineProperty(target, key, snapshot.own)
    return true
  } catch {
    return false
  }
}

/**
 * Restore the methods that are still our own wrappers once no activation owns
 * the record. If another layer sits on top of ours, leave it alone and report
 * false so the record survives for a later activation to re-evaluate.
 */
function restoreSidebar(sidebar: ResourceSidebar, record: PatchRecord): boolean {
  const openResourceDone = restoreMethod(sidebar, 'openResource', record.openResource, record.wrappedOpenResource)
  const openResourceInDone = record.openResourceIn === undefined
    || restoreMethod(sidebar, 'openResourceIn', record.openResourceIn, record.wrappedOpenResourceIn)
  return openResourceDone && openResourceInDone
}

/**
 * Install the normalizer while the optional `sidebarRight` service is
 * available. Every activation adds an owner token; the wrappers are restored
 * only when the last owner is disposed (with its plugin or with the service).
 * Wrappers are never stacked, and restoration does not rely on method
 * identity because Cordis tracked services hand out a fresh proxy per read.
 * @param ctx - the dsh-ops client plugin context.
 * @param windows - override for the platform check; defaults to the current client.
 */
export function installFileLinkFix(ctx: Context, windows: boolean = isWindowsClientPlatform()): void {
  if (!windows) return
  ctx.inject(['sidebarRight'], inner => {
    const sidebar = inner.get('sidebarRight' as never) as unknown as ResourceSidebar | undefined
    if (sidebar === undefined || typeof sidebar.openResource !== 'function') return
    const owner = Symbol('dsh-ops.file-link-fix.owner')
    let record = Reflect.get(sidebar, PATCH_KEY) as PatchRecord | undefined
    if (record !== undefined && record.owners.size === 0) {
      // A previous disposal left this record behind because another layer sat
      // on top of our wrapper. If our wrapper is back on top now, restore it
      // and start over; otherwise keep the record and reuse our layer below.
      if (restoreSidebar(sidebar, record)) {
        Reflect.deleteProperty(sidebar, PATCH_KEY)
        record = undefined
      }
    }
    if (record !== undefined) {
      record.owners.add(owner)
    } else {
      const openResource = readMethod(sidebar, 'openResource')
      const openResourceIn = typeof sidebar.openResourceIn === 'function' ? readMethod(sidebar, 'openResourceIn') : undefined
      const originalOpenResource = openResource.value as ResourceSidebar['openResource']
      const originalOpenResourceIn = openResourceIn?.value as ResourceSidebar['openResourceIn']
      const wrappedOpenResource = function (this: ResourceSidebar, address: unknown, options?: unknown): unknown {
        return originalOpenResource.call(this, normalizeFileResourceAddress(address, true), options)
      }
      const wrappedOpenResourceIn = originalOpenResourceIn === undefined ? undefined
        : function (this: ResourceSidebar, sessionId: unknown, address: unknown, options?: unknown): unknown {
            return originalOpenResourceIn.call(this, sessionId, normalizeFileResourceAddress(address, true), options)
          }
      if (!Reflect.set(sidebar, 'openResource', wrappedOpenResource)) return
      if (wrappedOpenResourceIn !== undefined && !Reflect.set(sidebar, 'openResourceIn', wrappedOpenResourceIn)) {
        restoreMethod(sidebar, 'openResource', openResource, wrappedOpenResource)
        return
      }
      record = { owners: new Set([owner]), openResource, openResourceIn, wrappedOpenResource, wrappedOpenResourceIn }
      if (!Reflect.set(sidebar, PATCH_KEY, record)) {
        restoreSidebar(sidebar, record)
        return
      }
    }
    const installed = record
    inner.effect(() => () => {
      if (!installed.owners.delete(owner)) return
      if (installed.owners.size > 0) return
      if (restoreSidebar(sidebar, installed)) Reflect.deleteProperty(sidebar, PATCH_KEY)
    }, 'dsh-ops: normalize Windows session file-resource addresses')
  })
}
