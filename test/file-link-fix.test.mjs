/** Built-in Windows session file-link normalization: address shape, sidebar wiring and teardown. */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import * as Cordis from '@deepseek-ai/cordis'
import { normalizeFileResourceAddress, installFileLinkFix } from '../lib/ui/settings/file-link-fix.js'
import { assert, test, report, PACKAGE_ROOT } from './lib/harness.mjs'
import { shutdown } from './lib/host.mjs'

const settle = async (rounds = 6) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)) }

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

await test('normalizes only the extra separator before a Windows drive in a session file resource', () => {
  assert.equal(
    normalizeFileResourceAddress('dsh-resource://file/session/s-1//D:/repo/a.ts'),
    'dsh-resource://file/session/s-1/D:/repo/a.ts')
  assert.equal(
    normalizeFileResourceAddress('dsh-resource://file/session/session_2//c:/Users/me/a.py?line=3#L10-L20'),
    'dsh-resource://file/session/session_2/c:/Users/me/a.py?line=3#L10-L20')
  for (const unchanged of [
    'dsh-resource://file/session/s-1/D:/repo/a.ts',
    'dsh-resource://file/session/s-1//home/me/a.ts',
    'dsh-resource://file/root//D:/repo/a.ts',
    'dsh-resource://file/session/s-1/dir//D:/repo/a.ts',
    'https://example.com/D:/repo/a.ts',
    'D:/repo/a.ts',
  ]) assert.equal(normalizeFileResourceAddress(unchanged), unchanged)
  assert.equal(normalizeFileResourceAddress(undefined), undefined)
  assert.equal(normalizeFileResourceAddress(null), null)
  const object = {}
  assert.equal(normalizeFileResourceAddress(object), object)
})

await test('wraps openResource and openResourceIn while sidebarRight is available, then restores them on disposal', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  const originalOpenResourceIn = sidebar.openResourceIn
  try {
    ctx.provide('sidebarRight', sidebar)
    const fiber = await ctx.plugin({ name: 'file-link-fix-test', apply(inner) { installFileLinkFix(inner) } })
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
    fiber = await ctx.plugin({ name: 'file-link-fix-test', apply(inner) { installFileLinkFix(inner) } })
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

await test('does not stack wrappers when the client bundle is activated more than once', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar()
  const originalOpenResource = sidebar.openResource
  try {
    ctx.provide('sidebarRight', sidebar)
    const first = await ctx.plugin({ name: 'file-link-fix-first', apply(inner) { installFileLinkFix(inner) } })
    await settle()
    const wrapped = sidebar.openResource
    const second = await ctx.plugin({ name: 'file-link-fix-second', apply(inner) { installFileLinkFix(inner) } })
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

await test('keeps a sidebar without openResourceIn untouched apart from openResource', async () => {
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const sidebar = createSidebar(false)
  const originalOpenResource = sidebar.openResource
  try {
    ctx.provide('sidebarRight', sidebar)
    const fiber = await ctx.plugin({ name: 'file-link-fix-test', apply(inner) { installFileLinkFix(inner) } })
    await settle()
    assert.notEqual(sidebar.openResource, originalOpenResource)
    assert.equal('openResourceIn' in sidebar, false)
    await fiber.dispose()
    await settle()
    assert.equal(sidebar.openResource, originalOpenResource)
    assert.equal('openResourceIn' in sidebar, false)
  } finally { await shutdown(ctx) }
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
  } finally { await shutdown(ctx) }
})

report('file-link-fix')
