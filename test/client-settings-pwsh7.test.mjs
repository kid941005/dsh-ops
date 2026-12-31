/** Built-in PowerShell 7 status: the settings views need no plugin-manager access. */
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
const snapshot = {
  platform: 'win32', modes: [], managed: [], git: [], powerShell: { supported: true },
  pwsh7: { platform: 'win32', enabled: true, overridePath: 'C:/pwsh/pwsh.exe',
    gate: { state: 'allow', version: '7.7.1', path: 'C:/pwsh/pwsh.exe', source: 'auto', reasonCode: 'allow', at: 1 },
    runtimeNote: '', installFailures: 0 },
}
const t = key => String(en[key] ?? key)
const settle = () => new Promise(resolve => setImmediate(resolve))

async function withSettings(initialInstaller, body) {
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
  try {
    await ctx.plugin(renderer.SlotRegistry)
    ctx.provide('remote', { async $mount() { return undefined } })
    ctx.provide('remote.opsSettings', { async snapshot() { return ok(snapshot) }, async pwsh7Status() { return ok(snapshot.pwsh7) } })
    if (initialInstaller) ctx.provide('remote.pluginManager', initialInstaller)
    await ctx.plugin({ inject: ['slots'], apply(inner) {
      inner.provide('locale', { register: () => () => {} })
      inner.slots.register({ name: 'root', children: {
        'plugins.row.config': { kind: 'keyed', scope: 'root' },
        'plugins.detail.section': { kind: 'list', scope: 'root' },
      } }, () => null)
    } })
    await ctx.plugin(plugin)
    const [section] = ctx.get('slots').entries('plugins.detail.section')
    const [config] = ctx.get('slots').entries('plugins.row.config')
    await act(async () => root.render(h(Fragment, null,
      h(section.component, { subject, t }), h(config.component, { form, view: 'page', t }))))
    await act(settle)
    const facts = () => [...container.querySelectorAll('dt')]
    const fact = label => facts().find(node => node.textContent === label)?.nextElementSibling
    const installButton = () => container.querySelector('[aria-label="' + en.installPwsh7 + '"]')
    await body({ container, fact, installButton, ctx })
  } finally {
    await act(async () => root.unmount())
    container.remove()
    await shutdown(ctx)
  }
}

await test('a late plugin manager never touches the mounted settings views or the executor draft', () => withSettings(undefined, async ({ container, fact, installButton, ctx }) => {
  assert.ok(container.querySelector('form'), 'the row is editable without a plugin manager')
  assert.equal(fact(en.statusPwsh7).textContent, 'Active（7.7.1）')
  assert.equal(fact(en.statusPwsh7Path).textContent, 'C:/pwsh/pwsh.exe')
  assert.equal(installButton(), null)
  const git = container.querySelectorAll('input[name="ops-executor"]')[1]
  await act(async () => git.click())
  const input = container.querySelector('.ops-input[type=text]')
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, 'C:/draft/bash.exe')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  let listCalls = 0
  let remove
  await act(async () => {
    remove = ctx.provide('remote.pluginManager', {
      listPlugins() { listCalls += 1; return Promise.resolve(ok([])) },
      async installBundle() { throw new Error('Unexpected install') },
    })
  })
  await act(settle)
  assert.equal(listCalls, 0, 'the bundle no longer subscribes to pluginManager')
  assert.equal(container.querySelector('.ops-input[type=text]'), input, 'late injection keeps the form mounted')
  assert.equal(input.value, 'C:/draft/bash.exe')
  assert.equal(container.querySelector('button[type=submit]').disabled, false)
  assert.equal(installButton(), null)
  assert.equal(fact(en.statusPwsh7).textContent, 'Active（7.7.1）')
  await act(async () => { await remove() })
  assert.equal(input.value, 'C:/draft/bash.exe')
}))

await test('an already mounted plugin manager is ignored and the built-in facts render', () => {
  let listCalls = 0
  return withSettings({
    listPlugins() { listCalls += 1; throw new Error('Unexpected list') },
    async installBundle() { throw new Error('Unexpected install') },
  }, async ({ container, fact, installButton }) => {
    assert.ok(container.querySelector('form'))
    assert.equal(installButton(), null)
    assert.equal(fact(en.statusPwsh7).textContent, 'Active（7.7.1）')
    assert.equal(fact(en.statusPwsh7Path).textContent, 'C:/pwsh/pwsh.exe')
    assert.equal(listCalls, 0)
  })
})

dom.window.close()
report('client-settings-pwsh7')
