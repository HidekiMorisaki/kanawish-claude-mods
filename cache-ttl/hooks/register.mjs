const PANE = 'prompt-cache-ttl'
const PANE_OPEN = { id: PANE, title: 'Cache TTL', rows: 14 }
const MAIN = 'main'
const LEAD_MS = 30_000
const MIN_REMAINING_MS = 4_000
const CALL_TIMEOUT_MS = 20_000
const KEEPALIVE_PROMPT = 'Reply with OK only. Do not call any tools for this message.'
const HEARTBEAT_MS = 5_000
const STALE_MS = 30_000
const KEY_PREFIX = 'live-cache-ttl:'
// Which rows of a session to keep warm, by session id: { rows, activeAt }.
// Any session's pane may mark a row; the session that owns it refreshes it.
const KEEP_PREFIX = 'keep-cache-ttl:'
// Only 1-hour caches are kept warm: a 5-minute one would take about 13
// requests an hour.
const KEPT_TTL = '1h'
// A session nobody has prompted for this long stops being kept warm.
const IDLE_LIMIT_MS = 4 * 3_600_000
const TTL_MS = { '5m': 300_000, '1h': 3_600_000 }
const LIVE = new Set(['pending', 'running', 'waiting', 'idle'])

function formatLeft(ms) {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
}

const instance = Math.random().toString(36).slice(2)
const steps = new Map()
const streaming = new Map()
const activeTurns = new Map()
const refreshes = new Map()
let generation = 0
let timer
let inPoll = false
let loading = false
let compacting = false
let closed = false
let active = false
let lastHeartbeat = -Infinity
let ownKey
let own = { session: '', rows: [] }
let peers = []
let keepRows = new Set()
let inFlight
let notice = ''

function stop(reason = '') {
  inFlight?.controller.abort()
  notice = reason
}

function reset() {
  generation++
  steps.clear()
  streaming.clear()
  activeTurns.clear()
  refreshes.clear()
  stop()
}

function buildRow(key, label, state, ttl, expiresAt, stamp) {
  const step = steps.get(key)
  const source = ttl && Number.isFinite(expiresAt) ? expiresAt : undefined
  const refresh = refreshes.get(key)
  const matches = refresh && refresh.source === source &&
    refresh.stamp === stamp && refresh.step === step
  return {
    key, label, state, ttl, source, step, stamp, kept: keepRows.has(key),
    expiresAt: matches && refresh.expiresAt ? refresh.expiresAt : source,
    outcome: matches ? refresh.outcome : step?.outcome ?? '',
    probe: Boolean(matches && refresh.expiresAt),
    attempted: Boolean(matches)
  }
}

async function exchange($, now, rows) {
  const key = KEY_PREFIX + own.session + ':' + instance
  if (ownKey && key !== ownKey) await $.store.delete(ownKey)
  ownKey = key
  await $.store.set(key, {
    at: now, session: own.session,
    rows: rows.map(({ key, label, state, ttl, expiresAt, outcome, probe, kept }) => (
      { key, label, state, ttl, expiresAt, outcome, probe, kept }
    ))
  })
  const keys = (await $.store.keys()).filter(k => k.startsWith(KEY_PREFIX) && k !== key)
  const snapshots = await Promise.all(keys.map(async k => {
    const item = await $.store.get(k)
    if (!item || !Number.isFinite(item.at) || !Array.isArray(item.rows)) return
    if (now - item.at <= STALE_MS) return item

    const { value, version } = await $.store.get(k, { isVersioned: true })
    if (value && now - value.at > STALE_MS) await $.store.delete(k, { ifVersion: version })
  }))
  peers = snapshots.filter(Boolean).sort((a, b) => a.session.localeCompare(b.session))
}

function nearExpiry(row, now) {
  const remaining = row.expiresAt - now
  if (row.attempted && !row.probe) return false
  if (!row.step?.tokens || row.step.mixed || streaming.has(row.key)) return false
  if (row.key === MAIN && (activeTurns.has(MAIN) || compacting)) return false
  if (row.key !== MAIN && (row.state !== 'idle' || activeTurns.has(row.key))) return false
  return remaining > MIN_REMAINING_MS && remaining <= LEAD_MS
}

async function refresh($, row) {
  const controller = new AbortController()
  let timeout
  inFlight = { key: row.key, controller }
  const attempt = { source: row.source, stamp: row.stamp, step: row.step, outcome: '' }
  refreshes.set(row.key, attempt)
  const previousExpiry = row.expiresAt
  try {
    if (row.key !== MAIN) {
      const agents = await $.agent.list()
      const agent = agents.find(item => item.id === row.key)
      if (agent?.status !== 'idle' || agent.lastRequest?.at !== row.stamp) {
        refreshes.delete(row.key)
        return
      }
    }
    const startedAt = await $.clock.now()
    if (closed || loading || !keepRows.has(row.key) ||
        previousExpiry - startedAt <= MIN_REMAINING_MS ||
        steps.get(row.key) !== row.step || streaming.has(row.key) || activeTurns.has(row.key) ||
        (row.key === MAIN && (activeTurns.has(MAIN) || compacting))) {
      refreshes.delete(row.key)
      return
    }
    if (row.key !== MAIN) {
      const delivered = await $.session.send({
        to: { agentId: row.key },
        text: KEEPALIVE_PROMPT
      })
      attempt.outcome = delivered.isDelivered ? 'Queued' : 'Could not send'
      return
    }
    timeout = $.clock.after(CALL_TIMEOUT_MS, () => controller.abort())
    const reply = await $.model.fork({
      prompt: KEEPALIVE_PROMPT
    }, { signal: controller.signal })
    if (controller.signal.aborted) return
    const read = reply.usage?.cache_read_input_tokens ?? 0
    const written = reply.usage?.cache_creation_input_tokens ?? 0
    if (reply.reason === 'api-error') {
      attempt.outcome = 'API ' + (reply.status ?? 'error')
      if (reply.status === 429 || reply.status === 401 || reply.status === 403) {
        await releaseAll($, own.session, 'Released: ' + attempt.outcome)
      }
    } else if (read >= row.step.tokens && written === 0) {
      attempt.expiresAt = startedAt + TTL_MS[row.ttl]
      attempt.outcome = 'Hit ' + read.toLocaleString() + ' tokens'
    } else {
      attempt.outcome = read > 0 ? 'Partial hit, cache rewritten' : 'Miss, not refreshed'
    }
  } catch {
    if (!controller.signal.aborted) attempt.outcome = 'Refresh request failed'
  } finally {
    timeout?.cancel()
    inFlight = undefined
    if (refreshes.get(row.key) === attempt && controller.signal.aborted && !attempt.outcome) {
      attempt.outcome = 'Aborted'
    }
    $.ui.invalidate('ui.render')
  }
}

async function poll($) {
  if (inPoll || closed) return
  inPoll = true
  const revision = generation
  try {
    const [now, session, usage, agents] = await Promise.all([
      $.clock.now(), $.session.id(), $.session.usage(), $.agent.list()
    ])
    if (closed || revision !== generation) return
    const cache = usage.promptCache
    await readKeep($, session, now)
    if (closed || revision !== generation) return
    const rows = [
      buildRow(MAIN, 'Main', activeTurns.has(MAIN) ? 'running' : 'idle',
        cache?.ttl, cache?.expiresAt, cache?.expiresAt)
    ]
    const active = agents.filter(agent => LIVE.has(agent.status))
    for (const { id, type, status, lastRequest } of active) {
      const ttl = lastRequest?.cacheTtl
      const deadline = ttl ? lastRequest.at + TTL_MS[ttl] : undefined
      rows.push(buildRow(id, type + ' ' + id.slice(0, 8), status, ttl, deadline, lastRequest?.at))
    }
    const present = new Set(rows.map(row => row.key))
    for (const key of steps.keys()) {
      if (!present.has(key) && !streaming.has(key)) steps.delete(key)
    }
    for (const key of refreshes.keys()) {
      if (!present.has(key)) refreshes.delete(key)
    }
    own = { session, rows }
    $.ui.invalidate('ui.render')

    if (keepRows.size && !inFlight && !loading) {
      const row = rows.filter(candidate => candidate.kept && candidate.ttl === KEPT_TTL &&
        nearExpiry(candidate, now))
        .sort((a, b) => a.expiresAt - b.expiresAt)[0]
      if (row) {
        const info = await $.session.info()
        if (!closed && generation === revision && !inFlight &&
            info.isHosted === false && info.state?.status !== 'waiting') {
          void refresh($, row)
        }
      }
    }
    if (now - lastHeartbeat >= HEARTBEAT_MS && generation === revision && !closed) {
      lastHeartbeat = now
      try {
        await exchange($, now, rows)
        $.ui.invalidate('ui.render')
      } catch {
        peers = []
      }
    }
  } finally {
    inPoll = false
  }
}

// Registers the command and starts polling once per session. The terminal
// REPL is ready at session.start; the desktop Code tab starts its session as
// an SDK host (no surface, not interactive) and attaches afterwards.
async function activate($) {
  if (active) return
  active = true
  closed = false
  await $.command.register({
    name: 'cache-ttl',
    description: 'Show cache TTLs and keep 1-hour caches warm',
    argumentHint: 'show | on | off',
    immediate: true
  })
  timer?.cancel()
  const tick = () => { void poll($).catch(() => {}) }
  timer = $.clock.every(1000, tick)
  tick()
}

async function hasDesktop($) {
  return (await $.session.surfaces()).includes('desktop')
}

// Reads this session's keep record: which rows to keep warm. A session
// nobody prompted for IDLE_LIMIT_MS is released.
async function readKeep($, session, now) {
  const key = KEEP_PREFIX + session
  const record = await $.store.get(key)
  const rows = Array.isArray(record?.rows) ? record.rows : []
  if (rows.length && now - (record.activeAt ?? 0) > IDLE_LIMIT_MS) {
    await $.store.delete(key)
    keepRows = new Set()
    notice = 'Released after 4 hours without a prompt.'
    return
  }
  keepRows = new Set(rows)
}

async function writeKeep($, session, rows, now) {
  const key = KEEP_PREFIX + session
  if (rows.length) await $.store.set(key, { rows, activeAt: now })
  else await $.store.delete(key)
  if (session === own.session) keepRows = new Set(rows)
}

// Marks or unmarks one row of any session; the owning session acts on it.
async function toggleKeep($, session, rowKey) {
  const now = await $.clock.now()
  const record = await $.store.get(KEEP_PREFIX + session)
  const rows = new Set(Array.isArray(record?.rows) ? record.rows : [])
  if (rows.has(rowKey)) rows.delete(rowKey)
  else rows.add(rowKey)
  await writeKeep($, session, [...rows], now)
  const mark = item => item.key === rowKey ? { ...item, kept: rows.has(rowKey) } : item
  if (session === own.session) own = { ...own, rows: own.rows.map(mark) }
  peers = peers.map(peer => peer.session === session
    ? { ...peer, rows: peer.rows.map(mark) } : peer)
  if (rows.has(rowKey)) notice = ''
  $.ui.invalidate('ui.render')
  return rows.has(rowKey)
}

async function releaseAll($, session, reason = '') {
  await writeKeep($, session, [], await $.clock.now())
  if (session === own.session) {
    stop(reason)
    own = { ...own, rows: own.rows.map(item => ({ ...item, kept: false })) }
  }
  $.ui.invalidate('ui.render')
}

// A person's prompt keeps this session's marks alive for IDLE_LIMIT_MS more.
async function touchKeep($) {
  if (!keepRows.size || !own.session) return
  await writeKeep($, own.session, [...keepRows], await $.clock.now())
}

// A press or a pick from a person at the terminal or the desktop app.
function isPersonSurface(surface) {
  return surface === 'terminal' || surface === 'desktop'
}

async function isPaneShown($) {
  try {
    const pane = (await $.ui.panes()).find(item => item.id === PANE)
    return Boolean(pane?.isPlaced && pane.isShown)
  } catch {
    return false
  }
}

// The Details button of the desktop's band row, and the TTL pane minimized to
// a widget: it opens the pane in the dock, or closes it while it is shown.
function openButton($, e, label) {
  const { Button } = $.ui.resolve(e)
  return Button({
    key: 'open-cache-ttl',
    label,
    variant: 'secondary',
    onPress: async press => {
      if (!isPersonSurface(press.surface)) return
      if (await isPaneShown($)) await $.ui.close({ id: PANE })
      else await $.ui.open(PANE_OPEN)
    }
  })
}

// The row's Keep warm toggle, for a 1-hour cache only.
function keepButton($, e, session, row) {
  const { Button } = $.ui.resolve(e)
  return Button({
    key: 'keep:' + session + ':' + row.key,
    label: row.kept ? 'Stop keeping' : 'Keep warm',
    variant: 'secondary',
    onPress: async press => {
      if (isPersonSurface(press.surface)) await toggleKeep($, session, row.key)
    }
  })
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    if ((e.isInteractive && e.surface === 'terminal') || await hasDesktop($)) {
      await activate($)
    }
    return next(e)
  })

  on('session.attach', { surface: 'desktop' }, async ($, e, next) => {
    await activate($)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    active = false
    closed = true
    stop()
    timer?.cancel()
    if (ownKey) {
      try {
        if (own.session) await $.store.delete(KEEP_PREFIX + own.session)
        await $.store.delete(ownKey)
      } catch {
        // Other sessions age out the previous heartbeat.
      }
    }
    return next(e)
  })

  on('session.stop', ($, e, next) => {
    inFlight?.controller.abort()
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    const kind = e.origin?.kind
    if (kind === 'composer' || kind === 'sdk' || kind === 'bridge') await touchKeep($)
    return next(e)
  })

  on('session.load', async ($, e, next) => {
    loading = true
    inFlight?.controller.abort()
    try {
      const result = await next(e)
      if (result.id) reset()
      return result
    } finally {
      loading = false
    }
  })

  on('classic.SessionStart', ($, e, next) => {
    if (e.source === 'clear' || e.source === 'resume' || e.source === 'fork') reset()
    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    if (e.trigger === 'precompute') return next(e)
    compacting = true
    if (inFlight?.key === MAIN) inFlight.controller.abort()
    try {
      const result = await next(e)
      if (!result.skip) {
        steps.delete(MAIN)
        refreshes.delete(MAIN)
      }
      return result
    } finally {
      compacting = false
    }
  })

  on('turn.start', ($, e, next) => {
    const key = e.agentId ?? MAIN
    activeTurns.set(key, e.turnId)
    if (inFlight?.key === key) inFlight.controller.abort()
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    const key = e.agentId ?? MAIN
    if (activeTurns.get(key) === e.turnId) activeTurns.delete(key)
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const key = e.agentId ?? MAIN
    const sequence = Symbol()
    const revision = generation
    const prior = steps.get(key)
    streaming.set(key, sequence)
    if (inFlight?.key === key) inFlight.controller.abort()
    try {
      const result = yield* next(e)
      if (revision === generation && streaming.get(key) === sequence && result.usage) {
        const used = result.usage
        const read = used.cache_read_input_tokens
        const written = used.cache_creation_input_tokens
        const oneHour = used.ephemeral_1h_input_tokens ?? 0
        const fiveMin = used.ephemeral_5m_input_tokens ?? 0
        const mixed = (oneHour > 0 && fiveMin > 0) ||
          (read > 0 && prior?.model === used.model && prior.mixed)
        const previous = refreshes.get(key)
        const queued = key !== MAIN && previous?.outcome === 'Queued'
        const outcome = queued
          ? (read >= previous.step.tokens
            ? 'Hit on next reply ' + read.toLocaleString() + ' tokens'
            : 'Full hit not confirmed on next reply')
          : ''
        steps.set(key, { tokens: read + written, mixed, model: used.model, outcome })
        refreshes.delete(key)
      }
      return result
    } finally {
      if (streaming.get(key) === sequence) streaming.delete(key)
    }
  })

  on('command.run', { command: 'cache-ttl' }, async ($, e, next) => {
    // Only the person's own input: Enter at the terminal, or the desktop Code
    // tab, whose lines arrive through its SDK host.
    const kind = e.origin?.kind
    if (kind !== 'composer' && !(kind === 'sdk' && await hasDesktop($))) return next(e)
    const [action = 'show', ...extra] = e.args.trim().split(/\s+/).filter(Boolean)
    if (extra.length || !['show', 'on', 'off'].includes(action)) {
      return { text: '/cache-ttl show | on | off' }
    }
    if (!own.session) own = { ...own, session: await $.session.id() }
    if (action === 'off') {
      await releaseAll($, own.session)
      return { text: 'This session is no longer kept warm.' }
    }
    if (action === 'on') {
      if (!keepRows.has(MAIN)) await toggleKeep($, own.session, MAIN)
      const ttl = own.rows.find(row => row.key === MAIN)?.ttl
      return { text: ttl && ttl !== KEPT_TTL
        ? 'Marked, but this conversation uses a ' + ttl + ' cache: only 1-hour caches are kept warm.'
        : 'This conversation is kept warm until 4 hours pass without a prompt.' }
    }
    const opened = await $.ui.open(PANE_OPEN)
    return opened.isPlaced ? {} : { text: 'Could not open the TTL pane.' }
  })

  // The desktop Code tab seats no widget for a pane a mod opens, so its
  // way in is a button in the band above the prompt.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.surface !== 'desktop' || e.props.hasSurvey || !active) return next(e)
    // A row of text and a button, as Session HUD's: the desktop draws a row
    // that holds a button alone as a rounder chip.
    const { Box, Text } = $.ui.resolve(e)
    // The transcript in view: the main conversation's, or a subagent's
    // opened from the tasks list. A subagent no longer live has no row.
    const agentId = e.props.view?.agentId
    const key = agentId ?? MAIN
    const row = own.rows.find(item => item.key === key)
    const label = agentId ? (row?.label ?? 'agent ' + agentId.slice(0, 8)) + ' ' : ''
    const left = row ? row.expiresAt - await $.clock.now() : NaN
    const summary = !Number.isFinite(left) ? 'not observed'
      : left <= 0 ? 'expired' : (row.probe ? '~' : '') + formatLeft(left)
    const color = left > 0 && left <= LEAD_MS ? 'warning' : 'inactive'
    // The same nesting as Session HUD's band, whose Details button is drawn
    // with the desktop's smaller corners.
    return Box({ flexDirection: 'column', children: [
      Box({ gap: 2, alignItems: 'center', flexWrap: 'wrap', overflow: 'hidden', children: [
        Box({ gap: 1, alignItems: 'center', flexShrink: 0, children: [
          Text({ bold: true, children: ['Cache TTL'] }),
          Text({ dimColor: color === 'inactive', color, children: [
            label + summary + (row?.kept ? ' (kept warm)' : '')
          ] })
        ] }),
        openButton($, e, 'Details')
      ] })
    ] })
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    if (e.props.placement === 'widget') return openButton($, e, 'Cache TTL')
    const { Box, Text } = $.ui.resolve(e)
    const isTerminal = e.surface === 'terminal'
    // Every bar takes the same width, a share of the pane, so bars line up
    // whatever follows them (a time, a result, a Keep warm button).
    const barWidth = Math.max(6, Math.floor(e.props.bodyColumns * 0.4))
    const now = await $.clock.now()
    const groups = [
      { ...own, title: 'This session' },
      ...peers.map(peer => ({ ...peer, title: 'Other session' }))
    ]
    const lines = [Text({ color: 'inactive', children: [
      'Keep warm refreshes a 1-hour cache about 30 seconds before it expires, ' +
      'until 4 hours pass without a prompt in that session.'
    ] })]
    for (const { title, session, rows } of groups) {
      const kept = rows.filter(row => row.kept).length
      const heading = Text({ bold: true, children: [
        title + ' ' + session.slice(0, 8) + (kept ? '  keeping ' + kept + ' warm' : '')
      ] })
      // On the desktop a session's heading sits apart from what is above it
      // and close to its own rows, so it reads as their label.
      lines.push(isTerminal ? heading : Box({ marginTop: 2, children: [heading] }))
      for (const row of rows) {
        const left = row.expiresAt - now
        const ttl = TTL_MS[row.ttl]
        const remaining = !Number.isFinite(left) ? 'not observed'
          : left <= 0 ? 'expired' : (row.probe ? '~' : '') + formatLeft(left)
        const color = left > 0 && left <= LEAD_MS ? 'warning' : left > 0 ? 'success' : 'inactive'
        const toggle = row.key && row.ttl === KEPT_TTL ? [keepButton($, e, session, row)] : []
        if (isTerminal) {
          const filled = left > 0 && ttl ? Math.min(8, Math.ceil(left * 8 / ttl)) : 0
          const bar = '█'.repeat(filled) + '░'.repeat(8 - filled)
          lines.push(Box({ gap: 1, children: [
            Text({ color, children: [
              row.label + '  ' + bar + '  ' + remaining +
              (row.ttl ? ' / ' + row.ttl : '') + '  ' + row.state +
              (row.outcome ? '  ' + row.outcome : '')
            ] }),
            ...toggle
          ] }))
          continue
        }
        // Graphical surfaces draw block glyphs wider than a cell, so the bar
        // is a filled Box there, as Session HUD's: one line per row, the bar
        // first, then the label and time left, the last result and the toggle.
        const filled = left > 0 && ttl ? Math.round(Math.min(left, ttl) * 100 / ttl) : 0
        lines.push(Box({ gap: 1, alignItems: 'center', children: [
          // minWidth as well: a row too wide for the pane (Stop keeping is
          // longer than Keep warm) shrinks a bar that has only width.
          Box({ width: barWidth, minWidth: barWidth, flexShrink: 0, height: 1, backgroundColor: 'subtle', overflow: 'hidden', children:
            filled > 0 ? [Box({ width: Math.max(filled, 1) + '%', height: 1, backgroundColor: color })] : []
          }),
          // When the row runs short, the label gives way, never the bar.
          Box({ flexShrink: 1, minWidth: 0, overflow: 'hidden', children: [
            Text({ color, wrap: 'truncate-end', children: [row.label + ' ' + remaining] })
          ] }),
          ...(row.outcome ? [Box({ flexShrink: 1, minWidth: 0, overflow: 'hidden', children: [
            Text({ color: 'inactive', wrap: 'truncate-end', children: [row.outcome] })
          ] })] : []),
          ...(toggle.length ? [Box({ flexShrink: 0, children: toggle })] : [])
        ] }))
      }
    }
    if (notice) lines.push(Text({ children: [notice] }))
    return Box({ flexDirection: 'column', children: lines })
  })
}
