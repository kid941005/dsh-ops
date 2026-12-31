/** Built-in PowerShell 7 runtime: settings, controller state, tools and the pwsh gate. */
import { assert, test, report } from './lib/harness.mjs'
import { mountPwsh7, Pwsh7Controller, readPwsh7Settings } from '../lib/pwsh7/mount.js'

function fakeContext() {
  const disposers = []
  const tools = new Map()
  const guards = []
  const prompts = []
  const handlers = new Map()
  const ctx = {
    logger: { info() {}, warn() {} },
    effect(factory) { const dispose = factory(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
    systemPrompt: {
      getSectionOrder() { return 1 },
      section(spec) { prompts.push(spec); return () => {} },
    },
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => { tools.delete(definition.name) } },
      guard(check) { guards.push(check); return () => { guards.splice(guards.indexOf(check), 1) } },
    },
    on(event, handler) { handlers.set(event, handler); return () => { handlers.delete(event) } },
  }
  return { ctx, tools, guards, prompts, handlers, dispose() { for (const dispose of disposers.reverse()) dispose() } }
}

await test('the built-in pwsh7 settings default the gate on and trim the override path', () => {
  assert.deepEqual(readPwsh7Settings({}), { gate: true, overridePath: '' })
  assert.deepEqual(readPwsh7Settings({ other: { pwsh7Gate: false, pwsh7OverridePath: '  C:/pwsh/pwsh.exe  ' } }),
    { gate: false, overridePath: 'C:/pwsh/pwsh.exe' })
  assert.deepEqual(readPwsh7Settings({ other: { pwsh7OverridePath: 42 } }), { gate: true, overridePath: '' })
  assert.deepEqual(readPwsh7Settings('not-a-config'), { gate: true, overridePath: '' })
})

await test('an unbound controller reports no enabled runtime and keeps its configured override', async () => {
  const controller = new Pwsh7Controller(() => ({ gate: true, overridePath: 'C:/pwsh/pwsh.exe' }))
  const snapshot = controller.snapshot()
  assert.equal(snapshot.platform, process.platform)
  assert.equal(snapshot.enabled, false)
  assert.equal(snapshot.overridePath, 'C:/pwsh/pwsh.exe')
  assert.equal(snapshot.gate.state, 'unknown')
  assert.equal(controller.isEnabled(), false)
  assert.equal(await controller.report(), 'The built-in PowerShell 7 runtime is not mounted.')
  assert.equal((await controller.refresh()).state, 'unknown')
})

await test('mountPwsh7 registers the PowerShell 7 tools and gates pwsh on Windows only', async () => {
  const fixture = fakeContext()
  const controller = new Pwsh7Controller(() => ({ gate: true, overridePath: '' }))
  try {
    mountPwsh7(fixture.ctx, controller)
    assert.equal(controller.snapshot().enabled, process.platform === 'win32')
    if (process.platform !== 'win32') {
      assert.equal(fixture.tools.size, 0)
      assert.equal(fixture.guards.length, 0)
      return
    }
    assert.deepEqual([...fixture.tools.keys()].sort(), ['pwsh7_install', 'pwsh7_status'])
    assert.equal(fixture.guards.length, 1)
    assert.equal(fixture.prompts.length, 1)
    assert.ok(fixture.handlers.has('tools/pre-execute'))
    // A gate that does not allow PowerShell 7 denies the host pwsh tool.
    controller.mount.state.gate = { state: 'deny', reasonCode: 'no-ps7', source: 'rows', at: Date.now() }
    assert.match(fixture.guards[0]({ name: 'pwsh' }), /dsh-ops blocked this call: no PowerShell 7/u)
    assert.equal(fixture.guards[0]({ name: 'bash' }), undefined)
    controller.mount.state.gate = { state: 'allow', version: '7.7.1', reasonCode: 'ok', source: 'shell', at: Date.now() }
    assert.equal(fixture.guards[0]({ name: 'pwsh' }), undefined)
    // Disabling the gate in config retires the tools' refusal even on a deny reading.
    controller.mount.state.gate = { state: 'deny', reasonCode: 'no-ps7', source: 'rows', at: Date.now() }
    const off = new Pwsh7Controller(() => ({ gate: false, overridePath: '' }))
    const offFixture = fakeContext()
    mountPwsh7(offFixture.ctx, off)
    assert.equal(off.isEnabled(), false)
    assert.equal(offFixture.guards[0]({ name: 'pwsh' }), undefined)
    offFixture.dispose()
    // The status tool returns a string report through its own output contract.
    const status = fixture.tools.get('pwsh7_status')
    const answer = await status.execute({ path: 'C:/missing/pwsh.exe' })
    assert.equal(typeof answer.report, 'string')
    assert.match(answer.report, /Requested path rejected/u)
    assert.equal(typeof status.output.render({}, answer)[0].text, 'string')
  } finally {
    fixture.dispose()
  }
})

report('pwsh7-builtin')
