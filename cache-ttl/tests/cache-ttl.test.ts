import { expect, mock, test } from 'claude-code/testing'
import type { RenderPropsOf } from 'claude-code'

const PANE_PROPS: RenderPropsOf['Pane'] = {
  title: 'Prompt cache TTL',
  isFocused: false,
  bodyColumns: 60,
  placement: 'dock',
  scroll: { offset: 0, bodyRows: 14 },
  view: {},
}

const PRESENTATION = { isFullscreen: false, columns: 80 }

// Stands in for the engine beneath the mod: what poll() and the command read.
function engine(on: Parameters<Parameters<typeof test>[1]>[1], surfaces: string[]) {
  const registered: string[] = []
  const clock = mock.clock(on)
  mock.store(on)
  on('command.register', (_, e) => {
    registered.push(e.name)
    return { value: { command: e.name } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.attach', (_, e) => ({ clientId: e.clientId }))
  on('session.surfaces', () => ({ value: surfaces }))
  on('session.id', () => ({ value: 'session-1' }))
  on('session.info', () => ({ value: { isHosted: false, state: { status: 'idle' } } }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: 50_000, window: 200_000, percent: 25 },
      rateLimits: [],
      promptCache: { ttl: '5m', expiresAt: 120_000 },
    },
  }))
  on('agent.list', () => ({ value: [] }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  return { registered, clock }
}

test('the terminal REPL registers /cache-ttl at start', async ($, on) => {
  const { registered } = engine(on, ['terminal'])
  await $.session.start({ cwd: '/project', surface: 'terminal', isInteractive: true })
  expect(registered).toEqual(['cache-ttl'])
})

test('the desktop Code tab registers /cache-ttl when it attaches', async ($, on) => {
  const surfaces: string[] = []
  const { registered } = engine(on, surfaces)
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })
  expect(registered).toEqual([])

  surfaces.push('desktop')
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:second' })
  expect(registered).toEqual(['cache-ttl'])
})

test('a -p run with nothing attached registers nothing', async ($, on) => {
  const { registered } = engine(on, [])
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })
  expect(registered).toEqual([])
})

test('the desktop pane draws a Progress bar, not glyphs', async ($, on) => {
  const { clock } = engine(on, ['desktop'])
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })
  await clock.settle()

  const pane = await $.ui.mount({
    plugin: 'cache-ttl',
    surface: 'desktop',
    component: 'Pane',
    requestId: 'prompt-cache-ttl',
    props: PANE_PROPS,
  })
  // Progress draws as a filled Box: 2:00 left of a 5m TTL is 40%.
  const tree = JSON.stringify(await pane.drawn())
  expect(tree).toContain('"width":"40%"')
  expect(await pane.find({ type: 'Text', text: /Main/ })).toBeDefined()
  expect(tree).not.toMatch(/█|░/)
  await pane.unmount()

  const terminal = await $.ui.mount({
    plugin: 'cache-ttl',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'prompt-cache-ttl',
    props: PANE_PROPS,
  })
  expect(await terminal.find({ type: 'Text', text: /░/ })).toBeDefined()
  await terminal.unmount()
})

test('an SDK line turns keepalive on only while the desktop is attached', async ($, on) => {
  const surfaces: string[] = []
  engine(on, surfaces)
  on('command.run', () => ({ text: 'passed on' }))
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })

  const headless = await $.command.run({
    command: 'cache-ttl', args: 'on 10', origin: { kind: 'sdk' }, presentation: PRESENTATION,
  })
  expect(headless.text).toBe('passed on')

  surfaces.push('desktop')
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  const desktop = await $.command.run({
    command: 'cache-ttl', args: 'on 10', origin: { kind: 'sdk' }, presentation: PRESENTATION,
  })
  expect(desktop.text).toMatch(/10 minutes/)

  const bridge = await $.command.run({
    command: 'cache-ttl', args: 'off', origin: { kind: 'bridge' }, presentation: PRESENTATION,
  })
  expect(bridge.text).toBe('passed on')
})
