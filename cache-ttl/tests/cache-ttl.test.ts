import { expect, mock, test } from 'claude-code/testing'
import type { RenderPropsOf } from 'claude-code'

const PANE_PROPS: RenderPropsOf['Pane'] = {
  title: 'Cache TTL',
  isFocused: false,
  bodyColumns: 60,
  placement: 'dock',
  scroll: { offset: 0, bodyRows: 14 },
  view: {},
}

const PRESENTATION = { isFullscreen: false, columns: 80 }

// Stands in for the engine beneath the mod: what poll() and the command read.
function engine(
  on: Parameters<Parameters<typeof test>[1]>[1],
  surfaces: string[],
  {
    isHosted = false,
    mainTtl = '5m',
    now = 0,
    entries = {},
  }: { isHosted?: boolean, mainTtl?: string, now?: number, entries?: Record<string, unknown> } = {},
) {
  const registered: string[] = []
  const opened: { id: string, placement?: string }[] = []
  const closed: string[] = []
  const shown = new Set<string>()
  const clock = mock.clock(on, { now })
  // The mod store in memory, kept here so a test reads what the mod wrote.
  const store = new Map<string, unknown>(Object.entries(entries))
  on('store.get', (_, e) => ({
    value: e.isVersioned ? { value: store.get(e.key), version: 1 } : store.get(e.key),
  }))
  on('store.set', (_, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    store.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('command.register', (_, e) => {
    registered.push(e.name)
    return { value: { command: e.name } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.attach', (_, e) => ({ clientId: e.clientId }))
  on('session.surfaces', () => ({ value: surfaces }))
  on('session.id', () => ({ value: 'session-1' }))
  on('session.info', () => ({ value: { isHosted, state: { status: 'idle' } } }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: 50_000, window: 200_000, percent: 25 },
      rateLimits: [],
      promptCache: { ttl: mainTtl, expiresAt: now + 120_000 },
    },
  }))
  on('agent.list', () => ({
    value: [{
      id: 'agent-12345678-abcd',
      type: 'general-purpose',
      status: 'idle',
      lastRequest: { at: 0, cacheTtl: '5m' },
    }],
  }))
  on('ui.open', (_, e) => {
    opened.push({ id: e.id, placement: e.placement })
    shown.add(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_, e) => {
    closed.push(e.id)
    shown.delete(e.id)
    return { value: undefined }
  })
  on('ui.panes', () => ({
    value: [...shown].map(id => ({ id, title: id, isShown: true, isFocused: false, isPlaced: true })),
  }))
  return { registered, clock, opened, closed, store }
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
  // The bar is a filled Box: 2:00 left of a 5m TTL is 40%. The label and the
  // time left share its line, with no TTL or state below it.
  const tree = JSON.stringify(await pane.drawn())
  expect(tree).toContain('"width":"40%"')
  expect(await pane.find({ type: 'Text', text: 'Main 2:00' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /idle/ })).toBeUndefined()
  // Every bar is as wide as every other: 40% of the 60-column pane.
  const bars = tree.match(/"width":24,"minWidth":24,"flexShrink":0/g) ?? []
  expect(bars.length).toBe(2)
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

test('an SDK line keeps the conversation warm only while the desktop is attached', async ($, on) => {
  const surfaces: string[] = []
  const { store } = engine(on, surfaces, { mainTtl: '1h' })
  on('command.run', () => ({ text: 'passed on' }))
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })

  const headless = await $.command.run({
    command: 'cache-ttl', args: 'on', origin: { kind: 'sdk' }, presentation: PRESENTATION,
  })
  expect(headless.text).toBe('passed on')

  surfaces.push('desktop')
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  const desktop = await $.command.run({
    command: 'cache-ttl', args: 'on', origin: { kind: 'sdk' }, presentation: PRESENTATION,
  })
  expect(desktop.text).toMatch(/kept warm/)
  expect(store.get('keep-cache-ttl:session-1')).toMatchObject({ rows: ['main'] })

  const bridge = await $.command.run({
    command: 'cache-ttl', args: 'off', origin: { kind: 'bridge' }, presentation: PRESENTATION,
  })
  expect(bridge.text).toBe('passed on')

  const off = await $.command.run({
    command: 'cache-ttl', args: 'off', origin: { kind: 'sdk' }, presentation: PRESENTATION,
  })
  expect(off.text).toMatch(/no longer kept warm/)
  expect(store.get('keep-cache-ttl:session-1')).toBeUndefined()
})

const BAND_PROPS: RenderPropsOf['AbovePrompt'] = {
  hasSurvey: false,
  isWorking: false,
  maxRows: 6,
  bodyColumns: 80,
  scroll: { offset: 0, bodyRows: 6 },
  view: {},
}

test('no pane opens unasked on the desktop', async ($, on) => {
  const { opened } = engine(on, ['desktop'])
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  expect(opened).toEqual([])
})

test('the desktop band holds one button that opens and closes the pane', async ($, on) => {
  const { opened, closed } = engine(on, ['desktop'])
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })

  const band = await $.ui.mount({
    plugin: 'cache-ttl',
    surface: 'desktop',
    component: 'AbovePrompt',
    props: BAND_PROPS,
  })
  expect(await band.find({ type: 'Text', text: 'Cache TTL' })).toBeDefined()
  const button = await band.find({ type: 'Button' })
  expect(button?.props.label).toBe('Details')
  expect(button?.props.variant).toBe('secondary')
  await band.press({ key: 'open-cache-ttl' })
  expect(opened).toEqual([{ id: 'prompt-cache-ttl', placement: undefined }])

  // Pressed again while the pane is shown, it closes the pane.
  await band.press({ key: 'open-cache-ttl' })
  expect(closed).toEqual(['prompt-cache-ttl'])
  expect(opened).toHaveLength(1)
  await band.unmount()

  const terminal = await $.ui.mount({
    plugin: 'cache-ttl',
    surface: 'terminal',
    component: 'AbovePrompt',
    props: BAND_PROPS,
  })
  expect(await terminal.find({ type: 'Button' })).toBeUndefined()
  await terminal.unmount()
})

test('the TTL pane minimized to a widget draws the launcher button', async ($, on) => {
  engine(on, ['desktop'])
  const pane = await $.ui.mount({
    plugin: 'cache-ttl',
    surface: 'desktop',
    component: 'Pane',
    requestId: 'prompt-cache-ttl',
    props: { ...PANE_PROPS, placement: 'widget' },
  })
  expect((await pane.drawn()).type).toBe('Button')
  await pane.unmount()
})

async function mountPane($: Parameters<Parameters<typeof test>[1]>[0]) {
  return $.ui.mount({
    plugin: 'cache-ttl',
    surface: 'desktop',
    component: 'Pane',
    requestId: 'prompt-cache-ttl',
    props: PANE_PROPS,
  })
}

test('Keep warm is offered on 1-hour rows only', async ($, on) => {
  const { clock } = engine(on, ['desktop'], { mainTtl: '1h' })
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })
  await clock.settle()

  const pane = await mountPane($)
  const keep = await pane.find({ type: 'Button', key: 'keep:session-1:main' })
  expect(keep?.props.label).toBe('Keep warm')
  expect(keep?.props.variant).toBe('secondary')
  expect(await pane.find({ type: 'Button', key: 'keep:session-1:agent-12345678-abcd' })).toBeUndefined()
  await pane.unmount()
})

test('Keep warm marks the row, and Stop keeping unmarks it', async ($, on) => {
  const { clock, store } = engine(on, ['desktop'], { mainTtl: '1h' })
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })
  await clock.settle()

  const pane = await mountPane($)
  await pane.press({ key: 'keep:session-1:main' })
  expect(store.get('keep-cache-ttl:session-1')).toEqual({ rows: ['main'], activeAt: 0 })
  expect((await pane.find({ type: 'Button', key: 'keep:session-1:main' }))?.props.label).toBe('Stop keeping')
  expect(await pane.find({ type: 'Text', text: /keeping 1 warm/ })).toBeDefined()

  const band = await $.ui.mount({
    plugin: 'cache-ttl',
    surface: 'desktop',
    component: 'AbovePrompt',
    props: BAND_PROPS,
  })
  expect(await band.find({ type: 'Text', text: '2:00 (kept warm)' })).toBeDefined()
  await band.unmount()

  await pane.press({ key: 'keep:session-1:main' })
  expect(store.get('keep-cache-ttl:session-1')).toBeUndefined()
  expect((await pane.find({ type: 'Button', key: 'keep:session-1:main' }))?.props.label).toBe('Keep warm')
  await pane.unmount()
})

test("another session's row can be marked from this pane", async ($, on) => {
  const now = 10_000
  const { clock, store } = engine(on, ['desktop'], {
    now,
    entries: {
      'live-cache-ttl:session-2:x': {
        at: now,
        session: 'session-2',
        rows: [{ key: 'main', label: 'Main', state: 'idle', ttl: '1h', expiresAt: now + 600_000 }],
      },
    },
  })
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })
  await clock.settle()

  const pane = await mountPane($)
  await pane.press({ key: 'keep:session-2:main' })
  expect(store.get('keep-cache-ttl:session-2')).toEqual({ rows: ['main'], activeAt: now })
  expect(store.get('keep-cache-ttl:session-1')).toBeUndefined()
  await pane.unmount()
})

test('a session nobody prompted for 4 hours is released', async ($, on) => {
  const now = 5 * 3_600_000
  const { clock, store } = engine(on, ['desktop'], {
    mainTtl: '1h',
    now,
    entries: { 'keep-cache-ttl:session-1': { rows: ['main'], activeAt: 0 } },
  })
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })
  await clock.settle()

  expect(store.get('keep-cache-ttl:session-1')).toBeUndefined()
  const pane = await mountPane($)
  expect(await pane.find({ type: 'Text', text: /Released after 4 hours/ })).toBeDefined()
  await pane.unmount()
})

test('a session prompted within 4 hours stays kept', async ($, on) => {
  const now = 3 * 3_600_000
  const { clock, store } = engine(on, ['desktop'], {
    mainTtl: '1h',
    now,
    entries: { 'keep-cache-ttl:session-1': { rows: ['main'], activeAt: 0 } },
  })
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })
  await clock.settle()

  expect(store.get('keep-cache-ttl:session-1')).toEqual({ rows: ['main'], activeAt: 0 })
})

test('the band shows the cache of the transcript in view', async ($, on) => {
  const { clock } = engine(on, ['desktop'])
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })
  await clock.settle()

  const main = await $.ui.mount({
    plugin: 'cache-ttl',
    surface: 'desktop',
    component: 'AbovePrompt',
    props: BAND_PROPS,
  })
  expect(await main.find({ type: 'Text', text: '2:00' })).toBeDefined()
  await main.unmount()

  const agent = await $.ui.mount({
    plugin: 'cache-ttl',
    surface: 'desktop',
    component: 'AbovePrompt',
    props: { ...BAND_PROPS, view: { agentId: 'agent-12345678-abcd' } },
  })
  expect(await agent.find({ type: 'Text', text: 'general-purpose agent-12 5:00' })).toBeDefined()
  await agent.unmount()

  const gone = await $.ui.mount({
    plugin: 'cache-ttl',
    surface: 'desktop',
    component: 'AbovePrompt',
    props: { ...BAND_PROPS, view: { agentId: 'agent-gone-0000' } },
  })
  expect(await gone.find({ type: 'Text', text: 'agent agent-go not observed' })).toBeDefined()
  await gone.unmount()
})
