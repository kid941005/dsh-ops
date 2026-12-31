/** Built-in Windows session file-link normalization: address shape, sidebar wiring, teardown and platform gating. */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import * as Cordis from '@deepseek-ai/cordis'
import {
  normalizeFileResourceAddress,
  installFileLinkFix,
  isWindowsClientPlatform,
} from '../lib/ui/settings/file-link-fix.js'
import { assert, test, report, PACKAGE_ROOT } from './lib/harness.mjs'
import { shutdown } from './lib/host.mjs'

const settle = async (rounds = 6) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)) }

/** Run `body` with a stubbed `navigator.platform`; restores the original global afterwards. */
async function withNavigator(value, body) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { value, configurable: true, writable: true })
  try { return await body() } finally {
    if (descriptor === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', descriptor)
  }
}

/** A stand-in sidebarRight whose methods record how the wrapper called them. */
function createSidebar(withOpenIn = true) {
  const calls = []
  const sidebar = {
    calls,
    openResource(address, options) { calls.push(['openResource', this === sidebar, address, options]); return 'opened' },
  }
  if (withOpenIn) {
    sidebar.openResourceIn = function (sessionId, address, options) {
      calls.push(['openResourceIn', this === sidebar, sessionId, address, options])
      return 'opened-in'
    }
  }
  return sidebar
}

/** A real Cordis tracked Service, whose reads hand out a fresh proxy per method access. */
class TrackedSidebar extends Cordis.Service {
  constructor(inner) {
    super(inner, 'sidebarRight')
    this.calls = []
  }
  openResource(address, options) { this.calls.push(['openResource', address, options]); return 'opened' }
  openResourceIn(sessionId, address, options) { this.calls.push(['openResourceIn', sessionId, address, options]); return 'opened-in' }
}

await test('normalizes only the extra separator before a Windows drive in a session file resource', () => {
  const normalize = address => normalizeFileResourceAddress(address, true)
  assert.equal(
    normalize('dsh-resource://file/session/s-1//D:/repo/a.ts'),
    'dsh-resource://file/session/s-1/D:/repo/a.ts')
  assert.equal(
    normalize('dsh-resource://file/session/session_2//c:/Users/me/a.py?line=3#L10-L20'),
    'dsh-resource://file/session/session_2/c:/Users/me/a.py?line=3#L10-L20')
  assert.equal(
    normalize('dsh-resource://file/session/s-1///D:/repo/a.ts'),
    'dsh-resource://file/session/s-1/D:/repo/a.ts',
    'any run of extra slashes before the drive collapses to one separator')
  for (const unchanged of [
    'dsh-resource://file/session/s-1/D:/repo/a.ts',
    'dsh-resource://file/session/s-1//home/me/a.ts',
    'dsh-resource://file/root//D:/repo/a.ts',
    'dsh-resource://file/session/s-1/dir//D:/repo/a.ts',
    'https://example.com/D:/repo/a.ts',
    'D:/repo/a.ts',
  ]) assert.equal(normalize(unchanged), unchanged)
  assert.equal(normalize(undefined), undefined)
  assert.equal(normalize(null), null)
  const object = {}
  assert.equal(normalize(object), object)
})

await test('leaves POSIX paths such as /D:/repo/a.ts alone when not running on Windows', async () => {
  const address = 'dsh-resource://file/session/s-1//D:/repo/a.ts'
  await withNavigator({ platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }, async () => {
    assert.equal(isWindowsClientPlatform(), false)
    assert.equal(normalizeFileResourceAddress(address), address)
    assert.equal(normalizeFileResourceAddress(address, false), address)
    assert.equal(normalizeFileResourceAddress(address, true), 'dsh-resource://file/session/s-1/D:/repo/a.ts')
  })
  await withNavigator({ platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, async () => {
    assert.equal(isWindowsClientPlatform(), true)
    assert.equal(normalizeFileResourceAddress(address), 'dsh-resource://file/session/s-1/D:/repo/a.ts')
  })
  // Older engines without navigator.platform fall back to the user agent, then to process.platform.
  await withNavigator({ platform: '', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, async () => {
    assert.equal(isWindowsClientPlatform(), true)
  })
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    for (const platform of ['win32', 'linux']) {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true })
      await withNavigator({ platform: '', userAgent: '' }, async () => {
        assert.equal(isWindowsClientPlatform(), platform === 'win32')
        assert.equal(
          normalizeFileResourceAddress(address),
          platform === 'win32' ? 'dsh-resource://file/session/s-1/D:/repo/a.ts' : address)
      })
    }
  } finally {
    if (platformDescriptor !== undefined) Object.defineProperty(process, 'platform', platformDescriptor)
  }
})

await test('does not install the wrapper on non-Windows clients', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  try {
    ctx.provide('sidebarRight', sidebar)
    await withNavigator({ platform: 'MacIntel' }, async () => {
      const fiber = await ctx.plugin({ name: 'file-link-fix-test', apply(inner) { installFileLinkFix(inner) } })
      await settle()
      assert.equal(sidebar.openResource, originalOpenResource)
      await fiber.dispose()
    })
  } finally { await shutdown(ctx) }
})

await test('wraps openResource and openResourceIn while sidebarRight is available, then restores them on disposal', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  const originalOpenResourceIn = sidebar.openResourceIn
  try {
    ctx.provide('sidebarRight', sidebar)
    const fiber = await ctx.plugin({ name: 'file-link-fix-test', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    assert.notEqual(sidebar.openResource, originalOpenResource)
    assert.notEqual(sidebar.openResourceIn, originalOpenResourceIn)
    assert.equal(
      ctx.get('sidebarRight').openResource('dsh-resource://file/session/s-1//D:/repo/a.ts', { reveal: true }),
      'opened')
    assert.equal(
      ctx.get('sidebarRight').openResourceIn('s-1', 'dsh-resource://file/session/s-1//C:/repo/b.py?line=2', { focus: true }),
      'opened-in')
    assert.deepEqual(sidebar.calls[0], ['openResource', true, 'dsh-resource://file/session/s-1/D:/repo/a.ts', { reveal: true }])
    assert.deepEqual(sidebar.calls[1], ['openResourceIn', true, 's-1', 'dsh-resource://file/session/s-1/C:/repo/b.py?line=2', { focus: true }])
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1//home/me/a.ts'), 'opened')
    assert.equal(sidebar.calls[2][2], 'dsh-resource://file/session/s-1//home/me/a.ts')
    await fiber.dispose()
    await settle()
    assert.equal(sidebar.openResource, originalOpenResource)
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
  } finally { await shutdown(ctx) }
})

await test('waits without failing when the host does not offer sidebarRight, and installs once it appears', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  let fiber
  try {
    fiber = await ctx.plugin({ name: 'file-link-fix-test', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    const sidebar = createSidebar()
    const originalOpenResource = sidebar.openResource
    ctx.provide('sidebarRight', sidebar)
    await settle(10)
    assert.notEqual(sidebar.openResource, originalOpenResource)
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    await fiber.dispose()
    await settle()
    assert.equal(sidebar.openResource, originalOpenResource)
  } finally { await shutdown(ctx) }
})

await test('does not stack wrappers when the client bundle is activated more than once (last disposed first)', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    const wrapped = sidebar.openResource
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    assert.equal(sidebar.openResource, wrapped, 'a second activation leaves the first wrapper in place')
    await second.dispose()
    await settle()
    assert.equal(sidebar.openResource, wrapped)
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls.length, 1)
    await first.dispose()
    await settle()
    assert.equal(sidebar.openResource, originalOpenResource)
  } finally { await shutdown(ctx) }
})

await test('keeps the wrapper while any activation is still alive (first disposed first)', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    const wrapped = sidebar.openResource
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    await first.dispose()
    await settle()
    assert.equal(sidebar.openResource, wrapped, 'the remaining activation keeps the single wrapper')
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    await second.dispose()
    await settle()
    assert.equal(sidebar.openResource, originalOpenResource)
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[1][2], 'dsh-resource://file/session/s-1//D:/repo/a.ts', 'original method receives the address verbatim')
  } finally { await shutdown(ctx) }
})

await test('works with a real Cordis tracked sidebar service and restores the raw method without relying on identity', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  try {
    const service = await ctx.plugin(TrackedSidebar)
    await settle()
    const raw = Reflect.get(ctx.get('sidebarRight'), Symbol.for('cordis.original'))
    assert.ok(raw instanceof TrackedSidebar)
    assert.equal(Object.getOwnPropertyDescriptor(raw, 'openResource'), undefined, 'method starts on the prototype')
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    assert.equal(
      ctx.get('sidebarRight').openResource('dsh-resource://file/session/s-1//D:/repo/a.ts', { reveal: true }),
      'opened')
    assert.equal(
      ctx.get('sidebarRight').openResourceIn('s-1', 'dsh-resource://file/session/s-1//C:/repo/b.py', { focus: true }),
      'opened-in')
    assert.deepEqual(raw.calls[0], ['openResource', 'dsh-resource://file/session/s-1/D:/repo/a.ts', { reveal: true }])
    assert.deepEqual(raw.calls[1], ['openResourceIn', 's-1', 'dsh-resource://file/session/s-1/C:/repo/b.py', { focus: true }])
    // Dispose the first activation while the second is still alive: the wrapper must survive.
    await first.dispose()
    await settle()
    assert.equal(raw.calls.length, 2)
    assert.equal(ctx.get('sidebarRight').openResource('dsh-resource://file/session/s-1//D:/repo/a.ts'), 'opened')
    assert.equal(raw.calls[2][1], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    // Last owner gone: the tracked proxy falls back to the prototype method, called with the raw address.
    await second.dispose()
    await settle()
    assert.equal(Object.getOwnPropertyDescriptor(raw, 'openResource'), undefined)
    assert.equal(Object.getOwnPropertyDescriptor(raw, 'openResourceIn'), undefined)
    assert.equal(Object.getOwnPropertyDescriptor(raw, Symbol.for('dsh-ops.file-link-fix.patch')), undefined)
    assert.equal(ctx.get('sidebarRight').openResource('dsh-resource://file/session/s-1//D:/repo/a.ts'), 'opened')
    assert.equal(raw.calls[3][1], 'dsh-resource://file/session/s-1//D:/repo/a.ts')
    // Re-activation after a clean restore installs exactly one wrapper again.
    const third = await ctx.plugin({ name: 'file-link-fix-third', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    assert.equal(ctx.get('sidebarRight').openResource('dsh-resource://file/session/s-1//D:/repo/a.ts'), 'opened')
    assert.equal(raw.calls[4][1], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    assert.equal(raw.calls.length, 5, 'one wrapper call reaches the original method once')
    await third.dispose()
    await settle()
    await service.dispose()
  } finally { await shutdown(ctx) }
})

/** Wrap `sidebar`'s methods in a fake third-party layer that remembers what it wrapped. */
function installThirdParty(sidebar, keys = ['openResource', 'openResourceIn']) {
  const saved = {}
  const outer = {}
  for (const key of keys) {
    const below = sidebar[key]
    saved[key] = below
    outer[key] = function (...args) { return below.apply(this, args) }
    sidebar[key] = outer[key]
  }
  return {
    outer,
    /** The standalone plugin's teardown: it restores whatever it saw when it loaded. */
    unload() { for (const key of keys) sidebar[key] = saved[key] },
  }
}

await test('leaves a later wrapper in place on disposal, stays dormant underneath, and retires once it resurfaces', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  const originalOpenResourceIn = sidebar.openResourceIn
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    const ours = sidebar.openResource
    const oursIn = sidebar.openResourceIn
    const thirdParty = installThirdParty(sidebar)
    assert.notEqual(sidebar.openResource, ours)
    // Disposing dsh-ops must leave the later wrapper in place.
    await first.dispose()
    await settle()
    assert.equal(sidebar.openResource, thirdParty.outer.openResource, 'the later third-party wrapper is not removed')
    assert.equal(sidebar.openResourceIn, thirdParty.outer.openResourceIn)
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1///D:/repo/a.ts', 'a disabled dsh-ops layer is dormant and passes addresses through')
    assert.equal(Reflect.get(sidebar, Symbol.for('dsh-ops.file-link-fix.patch')), undefined, 'the record leaves the service once nothing of ours is exposed; covered layers stay alive through their closure')
    // The standalone plugin unloads and restores our dormant wrapper on top.
    thirdParty.unload()
    assert.equal(sidebar.openResource, ours)
    assert.equal(sidebar.openResourceIn, oursIn)
    // Calling it must not normalize for a plugin that is no longer active: it retires itself.
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[1][2], 'dsh-resource://file/session/s-1///D:/repo/a.ts', 'the dormant layer passes the address through')
    assert.equal(sidebar.openResource, originalOpenResource, 'the dormant layer restored the original method on first use')
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
    assert.equal(Reflect.get(sidebar, Symbol.for('dsh-ops.file-link-fix.patch')), undefined, 'the record is gone once nothing of ours is left')
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls.length, 3, 'no wrapper remains in the chain')
    assert.equal(sidebar.calls[2][2], 'dsh-resource://file/session/s-1///D:/repo/a.ts')
  } finally { await shutdown(ctx) }
})

await test('re-activating while a later wrapper is still installed wraps it again and still retires the old layer cleanly', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  const originalOpenResourceIn = sidebar.openResourceIn
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    const ours = sidebar.openResource
    const oursIn = sidebar.openResourceIn
    const thirdParty = installThirdParty(sidebar)
    await first.dispose()
    await settle()
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    assert.notEqual(sidebar.openResource, ours)
    assert.notEqual(sidebar.openResource, thirdParty.outer.openResource)
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts', 'the fresh layer above the third-party wrapper normalizes')
    assert.equal(sidebar.openResourceIn('s-1', 'dsh-resource://file/session/s-1///C:/repo/b.py'), 'opened-in')
    assert.equal(sidebar.calls[1][3], 'dsh-resource://file/session/s-1/C:/repo/b.py')
    await second.dispose()
    await settle()
    assert.equal(sidebar.openResource, thirdParty.outer.openResource, 'disposal restores the third-party wrapper it wrapped')
    assert.equal(sidebar.openResourceIn, thirdParty.outer.openResourceIn)
    thirdParty.unload()
    assert.equal(sidebar.openResource, ours, 'the first activation layer was still below and resurfaces')
    assert.equal(sidebar.openResourceIn, oursIn)
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[2][2], 'dsh-resource://file/session/s-1///D:/repo/a.ts', 'the resurfaced dormant layer passes the address through')
    assert.equal(sidebar.openResource, originalOpenResource)
    assert.equal(sidebar.openResourceIn('s-1', 'dsh-resource://file/session/s-1///C:/repo/b.py'), 'opened-in')
    assert.equal(sidebar.calls[3][3], 'dsh-resource://file/session/s-1///C:/repo/b.py', 'the dormant openResourceIn passes the address through too')
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
    assert.equal(Reflect.get(sidebar, Symbol.for('dsh-ops.file-link-fix.patch')), undefined)
  } finally { await shutdown(ctx) }
})

await test('recovers when a third-party wrapper covers only openResource: reactivation re-wraps both methods', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  const originalOpenResourceIn = sidebar.openResourceIn
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    const ours = sidebar.openResource
    const oursIn = sidebar.openResourceIn
    // A third-party plugin that only wraps the public openResource method.
    const thirdParty = installThirdParty(sidebar, ['openResource'])
    await first.dispose()
    await settle()
    assert.equal(sidebar.openResource, thirdParty.outer.openResource)
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn, 'the uncovered method is restored immediately')
    assert.equal(Reflect.get(sidebar, Symbol.for('dsh-ops.file-link-fix.patch')), undefined, 'the record is not left behind on the service while only a covered layer survives')
    // Reactivate while the third-party wrapper is still there: both methods must normalize again.
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    assert.notEqual(sidebar.openResource, thirdParty.outer.openResource)
    assert.notEqual(sidebar.openResourceIn, originalOpenResourceIn)
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    assert.equal(sidebar.openResourceIn('s-1', 'dsh-resource://file/session/s-1///C:/repo/b.py'), 'opened-in')
    assert.equal(sidebar.calls[1][3], 'dsh-resource://file/session/s-1/C:/repo/b.py')
    await second.dispose()
    await settle()
    assert.equal(sidebar.openResource, thirdParty.outer.openResource)
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
    // The third-party plugin unloads: the dormant first layer resurfaces and retires on use.
    thirdParty.unload()
    assert.equal(sidebar.openResource, ours)
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[2][2], 'dsh-resource://file/session/s-1///D:/repo/a.ts')
    assert.equal(sidebar.openResource, originalOpenResource)
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
    assert.equal(Reflect.get(sidebar, Symbol.for('dsh-ops.file-link-fix.patch')), undefined)
  } finally { await shutdown(ctx) }
})

await test('re-wraps fresh when another plugin removed our layer from the chain entirely', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  const originalOpenResourceIn = sidebar.openResourceIn
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    // Someone replaces our wrappers with the originals without ever wrapping them.
    sidebar.openResource = originalOpenResource
    sidebar.openResourceIn = originalOpenResourceIn
    await first.dispose()
    await settle()
    assert.equal(sidebar.openResource, originalOpenResource)
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
    assert.equal(Reflect.get(sidebar, Symbol.for('dsh-ops.file-link-fix.patch')), undefined, 'no stale record survives when our layers were removed from the chain')
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    assert.notEqual(sidebar.openResource, originalOpenResource)
    assert.notEqual(sidebar.openResourceIn, originalOpenResourceIn)
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    assert.equal(sidebar.openResourceIn('s-1', 'dsh-resource://file/session/s-1///C:/repo/b.py'), 'opened-in')
    assert.equal(sidebar.calls[1][3], 'dsh-resource://file/session/s-1/C:/repo/b.py')
    await second.dispose()
    await settle()
    assert.equal(sidebar.openResource, originalOpenResource)
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
    assert.equal(Reflect.get(sidebar, Symbol.for('dsh-ops.file-link-fix.patch')), undefined)
  } finally { await shutdown(ctx) }
})

await test('keeps a sidebar without openResourceIn untouched apart from openResource', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar(false)
  const originalOpenResource = sidebar.openResource
  try {
    ctx.provide('sidebarRight', sidebar)
    const fiber = await ctx.plugin({ name: 'file-link-fix-test', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    assert.notEqual(sidebar.openResource, originalOpenResource)
    assert.equal('openResourceIn' in sidebar, false)
    await fiber.dispose()
    await settle()
    assert.equal(sidebar.openResource, originalOpenResource)
    assert.equal('openResourceIn' in sidebar, false)
  } finally { await shutdown(ctx) }
})

await test('package declares the sidebar-right client dependency so the host loads the service first', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'))
})

await test('shipped client bundle installs the fix when the host provides sidebarRight', async () => {
  let definition
  const previousWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load: value => { definition = value } } }
  try {
    vm.runInThisContext(fs.readFileSync(path.join(PACKAGE_ROOT, 'lib/client.js'), 'utf8'), { filename: 'lib/client.js' })
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
  assert.ok(definition)
  const existing = new Set()
  const external = name => {
    existing.add(name)
    if (name === 'react') return { createElement: () => null, Fragment: 'Fragment' }
    if (name === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: 'Fragment' }
    if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return { Switch: () => null }
    throw new Error(`unexpected external: ${name}`)
  }
  const plugin = definition.factory(external)
  assert.deepEqual([...existing].sort(), ['@deepseek-ai/dsh-client-ui-primitives/client', 'react', 'react/jsx-runtime'])
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  try {
    await withNavigator({ platform: 'Win32' }, async () => {
      ctx.provide('sidebarRight', sidebar)
      ctx.provide('locale', { register: () => () => {} })
      ctx.provide('remote', { async $mount() { return undefined } })
      ctx.provide('slots', { inject() {}, register() { return () => {} } })
      await ctx.plugin(plugin)
      await settle()
      assert.notEqual(sidebar.openResource, originalOpenResource)
      assert.equal(sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts'), 'opened')
      assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
      await settle()
      await shutdown(ctx)
      assert.equal(sidebar.openResource, originalOpenResource)
    })
  } finally { await shutdown(ctx) }
})

await test('retires the older covered layer when it resurfaces after the newer activation ended', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  const originalOpenResourceIn = sidebar.openResourceIn
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    const ours = sidebar.openResource
    const oursIn = sidebar.openResourceIn
    const thirdParty = installThirdParty(sidebar)
    // A second activation while the third-party wrapper covers our first layer.
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    await first.dispose()
    await settle()
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[1][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts', 'the second activation still normalizes')
    await second.dispose()
    await settle()
    assert.equal(sidebar.openResource, thirdParty.outer.openResource)
    assert.equal(Reflect.get(sidebar, Symbol.for('dsh-ops.file-link-fix.patch')), undefined, 'no record stays on the service while the older layer is covered')
    // The standalone plugin unloads and restores the first layer on top of the stack.
    thirdParty.unload()
    assert.equal(sidebar.openResource, ours)
    assert.equal(sidebar.openResourceIn, oursIn)
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[2][2], 'dsh-resource://file/session/s-1///D:/repo/a.ts', 'the resurfaced older layer is dormant and passes the address through')
    assert.equal(sidebar.openResource, originalOpenResource)
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
    assert.equal(Reflect.get(sidebar, Symbol.for('dsh-ops.file-link-fix.patch')), undefined)
  } finally { await shutdown(ctx) }
})

await test('rolls back a half-installed reactivation when the host rejects one of the methods', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  const originalOpenResourceIn = sidebar.openResourceIn
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    await first.dispose()
    await settle()
    // A read-only openResourceIn makes the second method fail after openResource succeeded.
    Object.defineProperty(sidebar, 'openResourceIn', { value: originalOpenResourceIn, writable: false, configurable: true })
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    assert.equal(sidebar.openResource, originalOpenResource, 'the already installed openResource wrapper was rolled back')
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
    assert.equal(Reflect.get(sidebar, Symbol.for('dsh-ops.file-link-fix.patch')), undefined, 'the failed activation leaves no record behind')
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1///D:/repo/a.ts', 'no wrapper is active after the failed activation')
    await second.dispose()
    await settle()
  } finally { await shutdown(ctx) }
})

await test('does not report success when a no-op setter swallows the wrapper assignment', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  const originalOpenResourceIn = sidebar.openResourceIn
  try {
    ctx.provide('sidebarRight', sidebar)
    Object.defineProperty(sidebar, 'openResourceIn', {
      configurable: true,
      get() { return originalOpenResourceIn },
      set() { /* silently ignores the write, Reflect.set still reports true */ },
    })
    const fiber = await ctx.plugin({ name: 'file-link-fix-test', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    assert.equal(sidebar.openResource, originalOpenResource, 'openResource is rolled back when openResourceIn cannot be wrapped')
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
    assert.equal(Reflect.get(sidebar, Symbol.for('dsh-ops.file-link-fix.patch')), undefined, 'no record is left behind')
    await fiber.dispose()
    await settle()
  } finally { await shutdown(ctx) }
})

await test('ignores a foreign or corrupted record under the shared patch symbol', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  const originalOpenResourceIn = sidebar.openResourceIn
  try {
    ctx.provide('sidebarRight', sidebar)
    const patchKey = Symbol.for('dsh-ops.file-link-fix.patch')
    // A foreign value with a plausible shape but no private brand, then a branded-looking corrupted one.
    Reflect.set(sidebar, patchKey, { owners: new Set([Symbol('ghost')]), layers: [] })
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    assert.notEqual(sidebar.openResource, originalOpenResource)
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts', 'the forged owner count does not disable the fix')
    await first.dispose()
    await settle()
    assert.equal(sidebar.openResource, originalOpenResource)
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
    assert.equal(Reflect.get(sidebar, patchKey), undefined, 'the foreign record was replaced and then cleaned up by its own installer')
    Reflect.set(sidebar, patchKey, { owners: new Set(), layers: 'corrupted' })
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    assert.notEqual(sidebar.openResource, originalOpenResource)
    await second.dispose()
    await settle()
    assert.equal(sidebar.openResource, originalOpenResource)
    assert.equal(Reflect.get(sidebar, patchKey), undefined)
  } finally { await shutdown(ctx) }
})

await test('retires a dormant layer that resurfaces through a Cordis tracked shadow proxy', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  try {
    const service = await ctx.plugin(TrackedSidebar)
    await settle()
    const raw = Reflect.get(ctx.get('sidebarRight'), Symbol.for('cordis.original'))
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    const ours = raw.openResource
    // A standalone plugin reads through the tracked proxy (a fresh shadow) and installs its wrapper on the raw object.
    const savedOpen = ctx.get('sidebarRight').openResource
    const savedOpenIn = ctx.get('sidebarRight').openResourceIn
    ctx.get('sidebarRight').openResource = function outer(...args) { return savedOpen.apply(this, args) }
    ctx.get('sidebarRight').openResourceIn = function outerIn(...args) { return savedOpenIn.apply(this, args) }
    assert.notEqual(raw.openResource, ours)
    await first.dispose()
    await settle()
    assert.equal(raw.openResource, raw.openResource, 'the third-party wrapper stays in place')
    assert.equal(ctx.get('sidebarRight').openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(raw.calls[0][1], 'dsh-resource://file/session/s-1///D:/repo/a.ts', 'the dormant layer passes the address through')
    // The standalone plugin unloads and writes back the shadow proxy it had saved.
    ctx.get('sidebarRight').openResource = savedOpen
    ctx.get('sidebarRight').openResourceIn = savedOpenIn
    assert.notEqual(raw.openResource, ours, 'the raw own property is now the tracked shadow proxy, not our function')
    assert.equal(ctx.get('sidebarRight').openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(raw.calls[1][1], 'dsh-resource://file/session/s-1///D:/repo/a.ts', 'the dormant layer still passes addresses through')
    assert.equal(Object.getOwnPropertyDescriptor(raw, 'openResource'), undefined, 'the shadow proxy was recognised by token and the prototype method is back')
    assert.equal(Object.getOwnPropertyDescriptor(raw, 'openResourceIn'), undefined)
    assert.equal(Reflect.get(raw, Symbol.for('dsh-ops.file-link-fix.patch')), undefined)
    assert.equal(ctx.get('sidebarRight').openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(raw.calls.length, 3, 'no wrapper remains in the chain')
    assert.equal(raw.calls[2][1], 'dsh-resource://file/session/s-1///D:/repo/a.ts')
    await service.dispose()
  } finally { await shutdown(ctx) }
})

await test('keeps normalizing while an activation is alive even when a third-party unload resurrects an older dormant layer', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  try {
    const service = await ctx.plugin(TrackedSidebar)
    await settle()
    const raw = Reflect.get(ctx.get('sidebarRight'), Symbol.for('cordis.original'))
    const a = await ctx.plugin({ name: 'file-link-fix-a', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    // Third party reads through tracked (shadow proxies) and wraps on top.
    const savedOpen = ctx.get('sidebarRight').openResource
    const savedOpenIn = ctx.get('sidebarRight').openResourceIn
    ctx.get('sidebarRight').openResource = function outer(...args) { return savedOpen.apply(this, args) }
    ctx.get('sidebarRight').openResourceIn = function outerIn(...args) { return savedOpenIn.apply(this, args) }
    await a.dispose()
    await settle()
    // A second activation installs above the third-party wrapper and ends again.
    const b = await ctx.plugin({ name: 'file-link-fix-b', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    await b.dispose()
    await settle()
    // A third activation is alive when the third party unloads and restores A's dormant layer.
    const c = await ctx.plugin({ name: 'file-link-fix-c', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    ctx.get('sidebarRight').openResource = savedOpen
    ctx.get('sidebarRight').openResourceIn = savedOpenIn
    assert.equal(ctx.get('sidebarRight').openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(raw.calls[0][1], 'dsh-resource://file/session/s-1/D:/repo/a.ts', 'an active dsh-ops keeps normalizing after the third party unloads')
    assert.equal(ctx.get('sidebarRight').openResourceIn('s-1', 'dsh-resource://file/session/s-1///C:/repo/b.py'), 'opened-in')
    assert.equal(raw.calls[1][2], 'dsh-resource://file/session/s-1/C:/repo/b.py')
    await c.dispose()
    await settle()
    assert.equal(Object.getOwnPropertyDescriptor(raw, 'openResource'), undefined, 'the last activation restores the resurrected dormant layer too')
    assert.equal(Object.getOwnPropertyDescriptor(raw, 'openResourceIn'), undefined)
    assert.equal(Reflect.get(raw, Symbol.for('dsh-ops.file-link-fix.patch')), undefined)
    assert.equal(ctx.get('sidebarRight').openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(raw.calls[2][1], 'dsh-resource://file/session/s-1///D:/repo/a.ts')
    assert.equal(raw.calls.length, 3, 'no wrapper remains in the chain')
    await service.dispose()
  } finally { await shutdown(ctx) }
})

await test('passes addresses through and keeps the layer reusable when the host refuses to restore a locked property', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    const ours = sidebar.openResource
    // Lock the wrapper as a non-configurable own property so deleteProperty cannot restore the prototype method.
    Object.defineProperty(sidebar, 'openResource', { value: ours, writable: false, configurable: false })
    await first.dispose()
    await settle()
    assert.equal(sidebar.openResource, ours, 'the locked wrapper cannot be removed')
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1///D:/repo/a.ts', 'a layer that could not be restored is dormant and passes the address through')
    // Re-activating reuses the layer still exposed at the top and normalizes again.
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, true) } })
    await settle()
    assert.equal(sidebar.openResource, ours, 'the still exposed layer is reused, not stacked')
    assert.equal(sidebar.openResource('dsh-resource://file/session/s-1///D:/repo/a.ts'), 'opened')
    assert.equal(sidebar.calls[1][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    await second.dispose()
    await settle()
  } finally { await shutdown(ctx) }
})

report('file-link-fix')
