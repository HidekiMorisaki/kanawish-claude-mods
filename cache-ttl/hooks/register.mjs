const PANE = 'prompt-cache-ttl'
const MAIN = 'main'
const LEAD_MS = 30_000
const MIN_REMAINING_MS = 4_000
const CALL_TIMEOUT_MS = 20_000
const KEEPALIVE_PROMPT = 'Reply with OK only. Do not call any tools for this message.'
const REQUEST_LIMIT = 24
const HEARTBEAT_MS = 5_000
const STALE_MS = 30_000
const KEY_PREFIX = 'live-cache-ttl:'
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
let own = { session: '', mode: 'OFF', rows: [] }
let peers = []
let armedUntil = 0
let requests = 0
let inFlight
let notice = ''

function stop(reason = '') {
  armedUntil = 0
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
    key, label, state, ttl, source, step, stamp,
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
    at: now, session: own.session, mode: own.mode,
    rows: rows.map(({ label, state, ttl, expiresAt, outcome, probe }) => (
      { label, state, ttl, expiresAt, outcome, probe }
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
    if (closed || loading || startedAt >= armedUntil ||
        previousExpiry - startedAt <= MIN_REMAINING_MS ||
        steps.get(row.key) !== row.step || streaming.has(row.key) || activeTurns.has(row.key) ||
        (row.key === MAIN && (activeTurns.has(MAIN) || compacting))) {
      refreshes.delete(row.key)
      return
    }
    requests++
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
        stop(attempt.outcome)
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
    if (armedUntil && now >= armedUntil) stop('Time limit reached')
    if (armedUntil && requests >= REQUEST_LIMIT && !inFlight) stop('Request limit reached')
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
    own = {
      session,
      rows,
      mode: armedUntil ? 'ON ' + requests + '/' + REQUEST_LIMIT : 'OFF'
    }
    $.ui.invalidate('ui.render')

    if (armedUntil && requests < REQUEST_LIMIT && !inFlight && !loading) {
      const row = rows.filter(candidate => nearExpiry(candidate, now))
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
    description: 'Show cache TTLs and control optional keepalive requests',
    argumentHint: 'show | on [minutes] | off',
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
        await $.store.delete(ownKey)
      } catch {
        // Other sessions age out the previous heartbeat.
      }
    }
    return next(e)
  })

  on('session.stop', ($, e, next) => {
    if (armedUntil) stop('Stopped from the session')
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
    const [action = 'show', minutes, ...extra] = e.args.trim().split(/\s+/).filter(Boolean)
    const duration = minutes === undefined ? 120 : Number(minutes)
    if (extra.length || (action !== 'on' && minutes !== undefined) ||
        (action === 'on' && (!/^\d*$/.test(minutes ?? '') ||
          !Number.isInteger(duration) || duration < 1 || duration > 240)) ||
        !['show', 'on', 'off'].includes(action)) {
      return { text: '/cache-ttl show | on [1–240 minutes] | off' }
    }
    if (action === 'off') {
      stop()
      $.ui.invalidate('ui.render')
      return { text: 'Keepalive requests stopped.' }
    }
    if (action === 'on') {
      const info = await $.session.info()
      if (info.isHosted !== false) {
        return { text: 'Keepalive can be turned on only in a local Claude Code session.' }
      }
      if (armedUntil || inFlight) return { text: 'Keepalive is already on. Turn it off before changing it.' }
      armedUntil = await $.clock.now() + duration * 60_000
      requests = 0
      notice = ''
      return { text: 'Keepalive on for ' + duration + ' minutes, up to ' + REQUEST_LIMIT + ' requests.' }
    }
    const opened = await $.ui.open({ id: PANE, title: 'Prompt cache TTL', rows: 14 })
    return opened.isPlaced ? {} : { text: 'Could not open the TTL pane.' }
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    const { Box, Text, Progress } = $.ui.resolve(e)
    const isTerminal = e.surface === 'terminal'
    const now = await $.clock.now()
    const groups = [
      { ...own, title: 'This session' },
      ...peers.map(peer => ({ ...peer, title: 'Other session' }))
    ]
    const lines = []
    for (const { title, session, mode, rows } of groups) {
      lines.push(Text({ bold: true, children: [
        title + ' ' + session.slice(0, 8) + '  keepalive ' + mode
      ] }))
      for (const row of rows) {
        const left = row.expiresAt - now
        const ttl = TTL_MS[row.ttl]
        const remaining = !Number.isFinite(left) ? 'not observed'
          : left <= 0 ? 'expired' : (row.probe ? '~' : '') + formatLeft(left)
        const color = left > 0 && left <= LEAD_MS ? 'warning' : left > 0 ? 'success' : 'inactive'
        const status = (row.ttl ? row.ttl + '  ' : '') + row.state +
          (row.outcome ? '  ' + row.outcome : '')
        if (isTerminal) {
          const filled = left > 0 && ttl ? Math.min(8, Math.ceil(left * 8 / ttl)) : 0
          const bar = '█'.repeat(filled) + '░'.repeat(8 - filled)
          lines.push(Text({ color, children: [
            row.label + '  ' + bar + '  ' + remaining +
            (row.ttl ? ' / ' + row.ttl : '') + '  ' + row.state +
            (row.outcome ? '  ' + row.outcome : '')
          ] }))
          continue
        }
        // Graphical surfaces draw block glyphs wider than a cell, so the bar
        // is a Progress element there: its label row carries the time left.
        lines.push(Box({ flexDirection: 'column', marginTop: 1, children: [
          Progress({
            label: row.label,
            value: left > 0 && ttl ? Math.min(left, ttl) : 0,
            max: ttl ?? 1,
            valueText: remaining,
            color
          }),
          Text({ color: 'inactive', children: [status] })
        ] }))
      }
    }
    if (notice) lines.push(Text({ children: [notice] }))
    return Box({ flexDirection: 'column', children: lines })
  })
}
