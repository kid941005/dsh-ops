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

/** Wrap the sidebar methods like an independent plugin would; unload writes back what it saw. */
function installThirdParty(sidebar, keys = ['openResource', 'openResourceIn']) {
  const saved = {}
  const outer = {}
  for (const key of keys) {
    saved[key] = sidebar[key]
    const below = saved[key]
    outer[key] = function (...args) { return below.apply(this, args) }
    sidebar[key] = outer[key]
  }
  return { outer, unload() { for (const key of keys) sidebar[key] = saved[key] } }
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

await test('client platform falls back from navigator.platform to UA and then process.platform', async () => {
  const address = 'dsh-resource://file/session/s-1//D:/repo/a.ts'
  await withNavigator({ platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }, async () => {
    assert.equal(isWindowsClientPlatform(), false)
    assert.equal(normalizeFileResourceAddress(address), address)
  })
  await withNavigator({ platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, async () => {
    assert.equal(isWindowsClientPlatform(), true)
    assert.equal(normalizeFileResourceAddress(address), 'dsh-resource://file/session/s-1/D:/repo/a.ts')
  })
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    // Empty platform plus a non-Windows UA must still fall through to process.platform.
    await withNavigator({ platform: '', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }, async () => {
      assert.equal(isWindowsClientPlatform(), true)
      assert.equal(normalizeFileResourceAddress(address), 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    })
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    await withNavigator({ platform: '', userAgent: '' }, async () => {
      assert.equal(isWindowsClientPlatform(), false)
      assert.equal(normalizeFileResourceAddress(address), address)
    })
  } finally {
    if (platformDescriptor !== undefined) Object.defineProperty(process, 'platform', platformDescriptor)
  }
})

await test('the host platform decides; the client platform is only the fallback', async () => {
  for (const scenario of [
    { nav: 'Win32', host: 'linux', expectFix: false },
    { nav: 'MacIntel', host: 'win32', expectFix: true },
    { nav: 'Win32', host: undefined, expectFix: true },
    { nav: 'Linux x86_64', host: undefined, expectFix: false },
  ]) {
    const ctx = new Cordis.Context()
    ctx.logger.level = 0
    const sidebar = createSidebar()
    const original = sidebar.openResource
    try {
      ctx.provide('sidebarRight', sidebar)
      await withNavigator({ platform: scenario.nav }, async () => {
        const options = scenario.host === undefined ? {} : { platform: scenario.host }
        const fiber = await ctx.plugin({ name: 'file-link-fix-host-platform', apply(inner) { installFileLinkFix(inner, options) } })
        await settle()
        if (scenario.expectFix) {
          assert.notEqual(sidebar.openResource, original)
          sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
          assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
        } else {
          assert.equal(sidebar.openResource, original)
          sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
          assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1//D:/repo/a.ts')
        }
        await fiber.dispose()
        assert.equal(sidebar.openResource, original)
      })
    } finally { await shutdown(ctx) }
  }
})

await test('wraps both sidebar entry points, preserves this and options, and restores on dispose', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  const originalOpenResourceIn = sidebar.openResourceIn
  try {
    ctx.provide('sidebarRight', sidebar)
    const fiber = await ctx.plugin({ name: 'file-link-fix-test', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    const options = { focus: true }
    const result = sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts', options)
    assert.equal(result, 'opened')
    assert.deepEqual(sidebar.calls[0], ['openResource', true, 'dsh-resource://file/session/s-1/D:/repo/a.ts', options])
    const inResult = sidebar.openResourceIn('s-1', 'dsh-resource://file/session/s-1//C:/repo/b.py?line=2#L1', options)
    assert.equal(inResult, 'opened-in')
    assert.deepEqual(sidebar.calls[1], ['openResourceIn', true, 's-1', 'dsh-resource://file/session/s-1/C:/repo/b.py?line=2#L1', options])
    await fiber.dispose()
    assert.equal(sidebar.openResource, originalOpenResource)
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
  } finally { await shutdown(ctx) }
})

await test('restores a class-based sidebar whose methods live on the prototype', async () => {
  class ProtoSidebar {
    constructor() { this.calls = [] }
    openResource(address, options) { this.calls.push(['openResource', address, options]); return 'opened' }
    openResourceIn(sessionId, address, options) { this.calls.push(['openResourceIn', sessionId, address, options]); return 'opened-in' }
  }
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = new ProtoSidebar()
  try {
    ctx.provide('sidebarRight', sidebar)
    const fiber = await ctx.plugin({ name: 'file-link-fix-proto', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    assert.ok(Object.prototype.hasOwnProperty.call(sidebar, 'openResource'))
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.calls[0][1], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    await fiber.dispose()
    assert.equal(Object.prototype.hasOwnProperty.call(sidebar, 'openResource'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(sidebar, 'openResourceIn'), false)
    assert.equal(sidebar.openResource, ProtoSidebar.prototype.openResource)
  } finally { await shutdown(ctx) }
})

await test('waits without failing when the host never provides sidebarRight', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  try {
    const before = sidebar.openResource
    const beforeIn = sidebar.openResourceIn
    const fiber = await ctx.plugin({ name: 'file-link-fix-wait', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    assert.equal(sidebar.openResource, before, 'nothing is wrapped before the service arrives')
    ctx.provide('sidebarRight', sidebar)
    await settle(10)
    assert.notEqual(sidebar.openResource, before, 'the service arrival installs the wrapper')
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    await fiber.dispose()
    assert.equal(sidebar.openResource, before, 'disposal restores the original method')
    assert.equal(sidebar.openResourceIn, beforeIn, 'disposal restores the original second method')
  } finally { await shutdown(ctx) }
})

await test('two activations share one wrapper layer; either disposal order restores it at the end', async () => {
  for (const disposeFirstFirst of [true, false]) {
    const ctx = new Cordis.Context()
    ctx.logger.level = 0
    const sidebar = createSidebar()
    const originalOpenResource = sidebar.openResource
    const originalOpenResourceIn = sidebar.openResourceIn
    try {
      ctx.provide('sidebarRight', sidebar)
      const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
      await settle()
      const wrapped = sidebar.openResource
      const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
      await settle()
      assert.equal(sidebar.openResource, wrapped, 'the second activation reuses the exposed layer')
      const [a, b] = disposeFirstFirst ? [first, second] : [second, first]
      await a.dispose()
      assert.equal(sidebar.openResource, wrapped, 'one activation is still alive')
      sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
      assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
      await b.dispose()
      assert.equal(sidebar.openResource, originalOpenResource)
      assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
    } finally { await shutdown(ctx) }
  }
})

await test('works on a real Cordis tracked service and restores the raw target', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  try {
    await ctx.plugin(TrackedSidebar)
    const fiber = await ctx.plugin({ name: 'file-link-fix-tracked', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    const svc = ctx.get('sidebarRight')
    const raw = Reflect.get(svc, Symbol.for('cordis.original'))
    svc.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(raw.calls[0][1], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    svc.openResourceIn('s-1', 'dsh-resource://file/session/s-1//D:/repo/b.ts')
    assert.equal(raw.calls[1][2], 'dsh-resource://file/session/s-1/D:/repo/b.ts')
    await fiber.dispose()
    for (const key of ['openResource', 'openResourceIn']) {
      assert.equal(Object.getOwnPropertyDescriptor(raw, key), undefined)
    }
    svc.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(raw.calls[2][1], 'dsh-resource://file/session/s-1//D:/repo/a.ts')
  } finally { await shutdown(ctx) }
})

await test('leaves a later wrapper in place; the covered layer stays dormant and retires when it resurfaces', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  const originalOpenResourceIn = sidebar.openResourceIn
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    const ours = sidebar.openResource
    const oursIn = sidebar.openResourceIn
    const thirdParty = installThirdParty(sidebar)
    await first.dispose()
    assert.equal(sidebar.openResource, thirdParty.outer.openResource, 'the third-party wrapper is never removed')
    assert.equal(sidebar.openResourceIn, thirdParty.outer.openResourceIn)
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1//D:/repo/a.ts', 'dormant layer does not normalize')
    thirdParty.unload()
    assert.equal(sidebar.openResource, ours)
    assert.equal(sidebar.openResourceIn, oursIn)
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.calls[1][2], 'dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.openResource, originalOpenResource, 'the layer retires on its first call after resurfacing')
    sidebar.openResourceIn('s-1', 'dsh-resource://file/session/s-1//D:/repo/b.ts')
    assert.equal(sidebar.calls[2][3], 'dsh-resource://file/session/s-1//D:/repo/b.ts')
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.calls.length, 4)
    assert.equal(sidebar.calls[3][2], 'dsh-resource://file/session/s-1//D:/repo/a.ts')
  } finally { await shutdown(ctx) }
})

await test('reactivating above a third-party wrapper still normalizes, and keeps doing so if that wrapper unloads while active', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    const ours = sidebar.openResource
    const oursIn = sidebar.openResourceIn
    const thirdParty = installThirdParty(sidebar)
    await first.dispose()
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    const above = sidebar.openResource
    assert.notEqual(above, ours)
    assert.notEqual(above, thirdParty.outer.openResource)
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    // The third-party plugin unloads while the second activation is alive: it writes back the
    // older dsh-ops layer it saw when it loaded. That layer shares state, sees a live owner,
    // and must resume normalizing instead of going dormant.
    thirdParty.unload()
    assert.equal(sidebar.openResource, ours)
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.calls[1][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    await second.dispose()
    // The resurrected layer is now dormant; its first call retires it.
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.calls[2][2], 'dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.openResource, originalOpenResource)
  } finally { await shutdown(ctx) }
})

await test('adopts a dormant layer resurrected by a third-party unload instead of stacking another wrapper', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    const ours = sidebar.openResource
    const thirdParty = installThirdParty(sidebar)
    await first.dispose()
    thirdParty.unload()
    assert.equal(sidebar.openResource, ours, 'the dormant layer resurfaced')
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    assert.equal(sidebar.openResource, ours, 'the resurfaced layer is adopted, not wrapped again')
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    await second.dispose()
    assert.equal(sidebar.openResource, originalOpenResource)
  } finally { await shutdown(ctx) }
})

await test('recovers when a third-party wrapper covers only openResource', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  const originalOpenResourceIn = sidebar.openResourceIn
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    const thirdParty = installThirdParty(sidebar, ['openResource'])
    await first.dispose()
    assert.equal(sidebar.openResource, thirdParty.outer.openResource)
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn, 'the uncovered method is restored immediately')
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    sidebar.openResourceIn('s-1', 'dsh-resource://file/session/s-1//D:/repo/b.ts')
    assert.equal(sidebar.calls[1][3], 'dsh-resource://file/session/s-1/D:/repo/b.ts')
    await second.dispose()
    assert.equal(sidebar.openResource, thirdParty.outer.openResource)
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
    thirdParty.unload()
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.calls[2][2], 'dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.openResource, originalOpenResource)
  } finally { await shutdown(ctx) }
})

await test('never mistakes a third-party Proxy around our layer for our own and keeps bookkeeping bounded', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  const originalOpenResourceIn = sidebar.openResourceIn
  try {
    ctx.provide('sidebarRight', sidebar)
    for (let round = 0; round < 4; round++) {
      const fiber = await ctx.plugin({ name: 'file-link-fix-round', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
      await settle()
      const ours = sidebar.openResource
      let thirdCalls = 0
      const proxy = new Proxy(ours, { apply(target, thisArg, args) { thirdCalls++; return Reflect.apply(target, thisArg, args) } })
      sidebar.openResource = proxy
      sidebar.openResourceIn = proxy
      await fiber.dispose()
      assert.equal(sidebar.openResource, proxy, 'a third-party proxy on top of ours is not removed')
      assert.equal(sidebar.openResourceIn, proxy)
      sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
      assert.equal(thirdCalls, 1)
      assert.equal(sidebar.calls.at(-1)[2], 'dsh-resource://file/session/s-1//D:/repo/a.ts', 'dormant layer passes through')
      // Simulate the third party removing its proxy entirely.
      sidebar.openResource = originalOpenResource
      sidebar.openResourceIn = originalOpenResourceIn
    }
    assert.equal(sidebar.openResource, originalOpenResource)
    assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
  } finally { await shutdown(ctx) }
})

await test('rolls back a half-installed activation when the second method throws and leaves no owner behind', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  Object.defineProperty(sidebar, 'openResourceIn', { configurable: true, get() { throw new Error('boom-in') } })
  try {
    ctx.provide('sidebarRight', sidebar)
    let fiber
    try { fiber = await ctx.plugin({ name: 'file-link-fix-throw', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } }) } catch {}
    await settle()
    assert.equal(sidebar.openResource, originalOpenResource, 'the first layer was rolled back')
    assert.equal(Object.getOwnPropertyDescriptor(sidebar, 'openResourceIn')?.get instanceof Function, true)
    if (fiber !== undefined) await fiber.dispose()
    // A later activation must not inherit a ghost owner: after it ends nothing normalizes.
    delete sidebar.openResourceIn
    sidebar.openResourceIn = function (sessionId, address, options) { sidebar.calls.push(['openResourceIn', this === sidebar, sessionId, address, options]); return 'opened-in' }
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    await second.dispose()
    assert.equal(sidebar.openResource, originalOpenResource)
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.calls.at(-1)[2], 'dsh-resource://file/session/s-1//D:/repo/a.ts')
  } finally { await shutdown(ctx) }
})

await test('refuses accessor-backed methods and read-only slots instead of writing into a backing store it cannot restore', async () => {
  // Accessor storing into a closure: a setter would accept the wrapper, but the getter would
  // keep exposing an accessor descriptor that cannot be put back exactly.
  {
    const ctx = new Cordis.Context()
    ctx.logger.level = 0
    const calls = []
    let stored = function openResource(address) { calls.push(address); return 'opened' }
    const originalStored = stored
    const sidebar = { get openResource() { return stored }, set openResource(value) { stored = value } }
    Object.defineProperty(sidebar, 'openResourceIn', { configurable: true, value: function () {}, writable: false })
    try {
      ctx.provide('sidebarRight', sidebar)
      const fiber = await ctx.plugin({ name: 'file-link-fix-accessor', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
      await settle()
      assert.equal(stored, originalStored, 'the setter was never used, so the backing store still holds the original')
      sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
      assert.equal(calls[0], 'dsh-resource://file/session/s-1//D:/repo/a.ts', 'no wrapper was installed')
      await fiber.dispose()
    } finally { await shutdown(ctx) }
  }
  // Read-only data property on the second method rolls the first one back.
  {
    const ctx = new Cordis.Context()
    ctx.logger.level = 0
    const sidebar = createSidebar()
    const originalOpenResource = sidebar.openResource
    const originalOpenResourceIn = sidebar.openResourceIn
    Object.defineProperty(sidebar, 'openResourceIn', { configurable: true, value: originalOpenResourceIn, writable: false })
    try {
      ctx.provide('sidebarRight', sidebar)
      const fiber = await ctx.plugin({ name: 'file-link-fix-readonly', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
      await settle()
      assert.equal(sidebar.openResource, originalOpenResource)
      assert.equal(sidebar.openResourceIn, originalOpenResourceIn)
      await fiber.dispose()
    } finally { await shutdown(ctx) }
  }
})

await test('rolls back when the host silently swallows the wrapper assignment', async () => {
  // A Proxy whose set trap reports success without writing: Reflect.set returns
  // true, but the exposed method never becomes our wrapper. The install must
  // notice and roll back, including its owner token: a later activation on the
  // same service must still be able to dispose cleanly.
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const target = createSidebar()
  const originalOpenResource = target.openResource
  const originalOpenResourceIn = target.openResourceIn
  let swallow = true
  const sidebar = new Proxy(target, {
    set(object, key, value) {
      if (swallow) return true
      object[key] = value
      return true
    },
  })
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-swallow', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    assert.equal(target.openResource, originalOpenResource, 'the swallowed write installed no wrapper')
    assert.equal(target.openResourceIn, originalOpenResourceIn)
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(target.calls[0][2], 'dsh-resource://file/session/s-1//D:/repo/a.ts', 'no normalization is active')
    await first.dispose()
    // Let writes through and activate again on the very same service. If the
    // swallowed attempt had left a ghost owner behind, owners.size would stay
    // above zero after this activation ends and the wrapper would survive.
    swallow = false
    const second = await ctx.plugin({ name: 'file-link-fix-after-swallow', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    assert.notEqual(target.openResource, originalOpenResource, 'the second activation installed a wrapper')
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(target.calls[1][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts', 'the second activation normalizes')
    await second.dispose()
    assert.equal(target.openResource, originalOpenResource, 'no ghost owner keeps the wrapper alive')
    assert.equal(target.openResourceIn, originalOpenResourceIn)
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(target.calls[2][2], 'dsh-resource://file/session/s-1//D:/repo/a.ts')
  } finally { await shutdown(ctx) }
})

await test('keeps a sidebar without openResourceIn untouched apart from openResource', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar(false)
  const originalOpenResource = sidebar.openResource
  try {
    ctx.provide('sidebarRight', sidebar)
    const fiber = await ctx.plugin({ name: 'file-link-fix-no-in', apply(inner) { installFileLinkFix(inner, { platform: 'win32' }) } })
    await settle()
    assert.equal(Object.prototype.hasOwnProperty.call(sidebar, 'openResourceIn'), false)
    sidebar.openResource('dsh-resource://file/session/s-1//D:/repo/a.ts')
    assert.equal(sidebar.calls[0][2], 'dsh-resource://file/session/s-1/D:/repo/a.ts')
    await fiber.dispose()
    assert.equal(sidebar.openResource, originalOpenResource)
    assert.equal(Object.prototype.hasOwnProperty.call(sidebar, 'openResourceIn'), false)
  } finally { await shutdown(ctx) }
})

await test('package keeps sidebar-right an optional runtime service instead of a hard client module edge', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'), false,
    'a broken sidebar-right bundle must never prevent the dsh-ops client from loading')
  const client = fs.readFileSync(path.join(PACKAGE_ROOT, 'lib', 'client.js'), 'utf8')
  assert.equal(client.includes('dsh-client-ui-sidebar-right'), false, 'the bundle does not import the sidebar package')
  assert.ok(client.includes('sidebarRight'), 'the fix waits for the optional service by name')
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

report('file-link-fix')
