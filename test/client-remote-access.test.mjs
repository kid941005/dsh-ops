/** The settings bundle resolves the Host's remotes only through live keys and the access gate. */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { JSDOM } from 'jsdom'
import * as Cordis from '@deepseek-ai/cordis'
import { loadRenderer } from './lib/client-renderer.mjs'
import { assert, test, report, PACKAGE_ROOT } from './lib/harness.mjs'
import { shutdown } from './lib/host.mjs'
import { en } from '../lib/ui/settings/locales.js'

const require = createRequire(import.meta.url)
const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://localhost/' })
for (const name of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Event']) globalThis[name] = dom.window[name]
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const { createElement: h, Fragment, act } = await import('react')
const { createRoot } = await import('react-dom/client')

/** Load one browser bundle the way the host's ModuleLoader does. */
function capture(file) {
  let definition
  window.__ModuleLoader__ = { load: value => { definition = value } }
  try { vm.runInThisContext(fs.readFileSync(file, 'utf8'), { filename: file }) }
  finally { delete window.__ModuleLoader__ }
  assert.ok(definition)
  return definition
}

const clientEntry = name => {
  const exported = require(name + '/package.json').exports['./client']
  const file = typeof exported === 'string' ? exported : exported.default
  return path.join(PACKAGE_ROOT, 'node_modules', name, file)
}

const primitives = { Switch: () => null }
const external = name => name === '@deepseek-ai/cordis' ? Cordis
  : name === '@deepseek-ai/dsh-client-ui-primitives/client' ? primitives
    : require(name)

const ok = value => ({ ok: true, value })
const subject = { kind: 'bundle', pkg: { name: 'dsh-ops', enabled: true, rows: [] } }
const snapshot = { platform: 'win32', modes: [], managed: [], git: [], powerShell: { supported: true } }
const t = key => String(en[key] ?? key)
const settle = () => new Promise(resolve => setImmediate(resolve))

/**
 * The Host's access gate as a test harness: it installs the callback's effects
 * exactly while `allowed`, and re-runs the callback on every later grant, which
 * is the contract `remoteAccess.whenAccess` documents.
 * @param {boolean} initial - whether the peer may call the observed endpoint.
 * @returns the gate service plus its test controls.
 */
function createGate(initial) {
  let allowed = initial
  const listeners = new Set()
  const actions = []
  const service = {
    // The Host's own policy hook; this fixture drives access answers, not copies.
    decide: () => ({ kind: 'allow' }),
    whenAccess(action, callback) {
      actions.push(action)
      let dispose
      const apply = () => {
        if (allowed) {
          if (dispose !== undefined) return
          // Run the callback now: a generator installs each yielded disposer as
          // it is produced, exactly as `whenAllowed` does on the Host.
          const result = callback()
          const stops = typeof result === 'function' ? [result] : [...result]
          dispose = () => { for (const stop of stops.reverse()) stop() }
        } else if (dispose !== undefined) {
          const stop = dispose
          dispose = undefined
          stop()
        }
      }
      listeners.add(apply)
      apply()
      return () => {
        listeners.delete(apply)
        if (dispose === undefined) return
        const stop = dispose
        dispose = undefined
        stop()
      }
    },
  }
  return {
    service,
    actions,
    allow() { allowed = true; for (const apply of listeners) apply() },
    deny() { allowed = false; for (const apply of listeners) apply() },
  }
}

/**
 * Mount the shipped settings bundle over the fixtures one check needs.
 * @param {object} options - which Host services this fixture publishes.
 * @param {(fixture: object) => Promise<void> | void} body - the check.
 */
async function withSettings(options, body) {
  const plugin = capture(path.join(PACKAGE_ROOT, 'lib/client.js')).factory(external)
  const renderer = loadRenderer(capture, clientEntry, external)
  const ctx = new Cordis.Context()
  ctx.logger.level = 0
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const form = {
    state: { value: {}, revision: 1, status: 'ready', writable: true },
    async mutate() { throw new Error('Unexpected write') },
  }
  const dshOps = { calls: 0 }
  try {
    await ctx.plugin(renderer.SlotRegistry)
    ctx.provide('remote', { async $mount() { return undefined } })
    if (options.opsSettings !== false) {
      ctx.provide('remote.opsSettings', options.opsSettingsRemote ?? { async snapshot() { return ok(snapshot) } })
    }
    if (options.alias === true) {
      ctx.provide('remote.dsh-ops', { async snapshot() { dshOps.calls += 1; return ok(snapshot) } })
    }
    if (options.access !== undefined) ctx.provide('remoteAccess', options.access.service)
    if (options.installer !== undefined) ctx.provide('remote.pluginManager', options.installer)
    await ctx.plugin({ inject: ['slots'], apply(inner) {
      inner.provide('locale', { register: () => () => {} })
      inner.slots.register({ name: 'root', children: {
        'plugins.row.config': { kind: 'keyed', scope: 'root' },
        'plugins.detail.section': { kind: 'list', scope: 'root' },
      } }, () => null)
    } })
    if (options.beforePlugin !== undefined) options.beforePlugin(ctx)
    const fiber = await ctx.plugin(plugin)
    const [section] = ctx.get('slots').entries('plugins.detail.section')
    const [config] = ctx.get('slots').entries('plugins.row.config')
    await act(async () => root.render(h(Fragment, null,
      h(section.component, { subject, t }), h(config.component, { form, view: 'page', t }))))
    await act(settle)
    await body({ container, ctx, dshOps, fiber })
  } finally {
    await act(async () => root.unmount())
    container.remove()
    await shutdown(ctx)
  }
}

const installButton = container => container.querySelector('[aria-label="' + en.installPwsh7 + '"]')

await test('the retired remote.dsh-ops key is never consulted', () => withSettings(
  { opsSettings: false, alias: true },
  async ({ container, dshOps }) => {
    // The bundle mounts `opsSettings`; the gateway names no service after the
    // package, so the alias cannot answer and the card must say so.
    const status = container.querySelector('[role=status]')
    assert.ok(status, 'the status card reports the missing remote')
    assert.match(status.textContent, /opsSettings remote is unavailable/u)
    assert.equal(dshOps.calls, 0, 'a package-name alias must not be read')
  }))

await test('the settings bundle never subscribes to the retired plugin-manager installer', async () => {
  const gate = createGate(false)
  const calls = []
  const installer = {
    listPlugins() { calls.push('listPlugins'); return Promise.resolve(ok([])) },
    async installBundle() { calls.push('installBundle'); return { application: 'applied' } },
  }
  await withSettings({ access: gate, installer }, async ({ container }) => {
    assert.deepEqual(gate.actions, [], 'the built-in runtime needs no plugin list permission')
    assert.equal(calls.length, 0)
    assert.equal(installButton(container), null)
    assert.ok([...container.querySelectorAll('dt')].some(node => node.textContent === en.statusPwsh7))
    // A later grant changes nothing: there is no companion installer to mount.
    await act(async () => { gate.allow(); await settle() })
    assert.equal(installButton(container), null)
    assert.equal(calls.length, 0)
    assert.ok([...container.querySelectorAll('dt')].some(node => node.textContent === en.statusPwsh7))
  })
})

await test('a permitted peer still keeps the built-in path without an installer', async () => {
  const gate = createGate(true)
  const calls = []
  const installer = {
    async listPlugins() { calls.push('listPlugins'); return ok([]) },
    async installBundle() { calls.push('installBundle'); return { application: 'applied' } },
  }
  await withSettings({ access: gate, installer }, async ({ container }) => {
    await act(settle)
    assert.deepEqual(gate.actions, [])
    assert.equal(calls.length, 0)
    assert.equal(installButton(container), null)
    assert.ok([...container.querySelectorAll('dt')].some(node => node.textContent === en.statusPwsh7Path))
  })
})

await test('a host with no access gate still renders the built-in status card', () => withSettings(
  { installer: { async listPlugins() { throw new Error('Unexpected list'); }, async installBundle() { throw new Error('Unexpected install') } } },
  async ({ container }) => {
    assert.equal(installButton(container), null)
    assert.ok([...container.querySelectorAll('dt')].some(node => node.textContent === en.statusPwsh7))
  }))

await test('the settings UI mounts and disposes while the host platform RPC is still pending', async () => {
  let resolveHost
  const sidebar = { openResource(address) { return address } }
  const original = sidebar.openResource
  await withSettings({
    opsSettingsRemote: {
      async snapshot() { return ok(snapshot) },
      hostPlatform() { return new Promise(resolve => { resolveHost = resolve }) },
    },
    beforePlugin(ctx) { ctx.provide('sidebarRight', sidebar) },
  }, async ({ container, ctx, fiber }) => {
    assert.ok(container.innerHTML.length > 0, 'the settings page rendered before the host answered')
    assert.ok(ctx.get('slots').entries('plugins.row.config').length > 0, 'the row config slot is registered')
    assert.ok(ctx.get('slots').entries('plugins.detail.section').length > 0, 'the detail slot is registered')
    assert.equal(sidebar.openResource, original, 'nothing is wrapped while the host has not answered')
    await act(async () => { await fiber.dispose() })
    assert.equal(typeof resolveHost, 'function', 'the host was asked')
    resolveHost({ ok: true, value: 'win32' })
    await act(settle)
    assert.equal(sidebar.openResource, original, 'a late answer after disposal installs nothing')
  })
})

await test('a throwing hostPlatform property falls back to the client platform', async () => {
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'Win32', userAgent: 'test' } })
  try {
    const sidebar = { openResource(address) { return address } }
    const original = sidebar.openResource
    const remote = { async snapshot() { return ok(snapshot) } }
    Object.defineProperty(remote, 'hostPlatform', { get() { throw new Error('getter boom') } })
    await withSettings({
      opsSettingsRemote: remote,
      beforePlugin(ctx) { ctx.provide('sidebarRight', sidebar) },
    }, async ({ container }) => {
      await act(settle)
      assert.ok(container.innerHTML.length > 0, 'the settings page still renders')
      assert.notEqual(sidebar.openResource, original, 'the client platform fallback installed the wrapper')
      assert.equal(sidebar.openResource('dsh-resource://file/session/s//D:/a.ts'), 'dsh-resource://file/session/s/D:/a.ts')
    })
  } finally {
    if (savedNavigator !== undefined) Object.defineProperty(globalThis, 'navigator', savedNavigator)
  }
})

dom.window.close()
report('client-remote-access')
