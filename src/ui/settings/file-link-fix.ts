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

/** Marker for the wrapper installed on one right-sidebar service object. */
const PATCH_KEY = Symbol.for('dsh-ops.file-link-fix.patch')

/** Structural slice of the sidebarRight service used by the fix. */
export interface ResourceSidebar {
  openResource(address: unknown, options?: unknown): unknown
  openResourceIn?(sessionId: unknown, address: unknown, options?: unknown): unknown
}

const WINDOWS_DRIVE_FILE_RESOURCE = /^(dsh-resource:\/\/file\/session\/[^/?#]+\/)\/([A-Za-z]:\/)/

/**
 * Remove only the extra leading slash between a session-scoped file resource
 * and a Windows drive path. Every other value is returned unchanged.
 * @param address - resource address handed to the sidebar controller.
 * @returns the normalized address, or the original value when it is not a
 * Windows drive file-resource address.
 */
export function normalizeFileResourceAddress(address: unknown): unknown {
  if (typeof address !== 'string') return address
  return address.replace(WINDOWS_DRIVE_FILE_RESOURCE, '$1$2')
}

/**
 * Install the normalizer while the optional `sidebarRight` service is
 * available. The injected scope is disposed with the plugin or with the
 * service, at which point the original methods are restored.
 * @param ctx - the dsh-ops client plugin context.
 */
export function installFileLinkFix(ctx: Context): void {
  ctx.inject(['sidebarRight'], inner => {
    const sidebar = inner.get('sidebarRight' as never) as unknown as ResourceSidebar | undefined
    if (sidebar === undefined || typeof sidebar.openResource !== 'function') return
    if (Reflect.get(sidebar, PATCH_KEY) === true) return
    const originalOpenResource = sidebar.openResource
    const originalOpenResourceIn = typeof sidebar.openResourceIn === 'function' ? sidebar.openResourceIn : undefined
    const wrappedOpenResource = function (this: ResourceSidebar, address: unknown, options?: unknown): unknown {
      return originalOpenResource.call(this, normalizeFileResourceAddress(address), options)
    }
    const wrappedOpenResourceIn = originalOpenResourceIn === undefined ? undefined
      : function (this: ResourceSidebar, sessionId: unknown, address: unknown, options?: unknown): unknown {
          return originalOpenResourceIn.call(this, sessionId, normalizeFileResourceAddress(address), options)
        }
    sidebar.openResource = wrappedOpenResource
    if (wrappedOpenResourceIn !== undefined) sidebar.openResourceIn = wrappedOpenResourceIn
    Reflect.set(sidebar, PATCH_KEY, true)
    inner.effect(() => () => {
      if (sidebar.openResource === wrappedOpenResource) sidebar.openResource = originalOpenResource
      if (wrappedOpenResourceIn !== undefined && sidebar.openResourceIn === wrappedOpenResourceIn) sidebar.openResourceIn = originalOpenResourceIn
      Reflect.deleteProperty(sidebar, PATCH_KEY)
    }, 'dsh-ops: normalize Windows session file-resource addresses')
  })
}
