import {mkdirSync, readFileSync, writeFileSync, renameSync, existsSync} from 'node:fs'
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'

const BEIJING_OFFSET_MS = 8 * 3600_000
const DAY_MS = 24 * 3600_000
const DEFAULT_INTERVAL_MS = 30 * 60_000
const OFFLINE_BASE_MS = 60_000
const HOLD_MAX_MS = DAY_MS
const SURE_HOUR = 12
const PAST_DAYS = 7
const MAX_HISTORY = 100
const VALID_OUTCOMES = new Set([
  'claimed', 'done', 'ineligible', 'inactive', 'failed',
  'captcha', 'action_required', 'own-app'
])

export function beijingDay(ms = Date.now()) {
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 10)
}

export function beijingHour(ms = Date.now()) {
  return new Date(ms + BEIJING_OFFSET_MS).getUTCHours()
}

export function nextBeijingMidnight(ms = Date.now()) {
  return (Math.floor((ms + BEIJING_OFFSET_MS) / DAY_MS) + 1) * DAY_MS - BEIJING_OFFSET_MS
}

export function parseClock(value) {
  if (typeof value !== 'string') return null
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!m) return null
  const hour = Number(m[1]), minute = Number(m[2])
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return {hour, minute}
}

export function checkinGate(nowMs, atStr) {
  const dayStart = Math.floor((nowMs + BEIJING_OFFSET_MS) / DAY_MS) * DAY_MS - BEIJING_OFFSET_MS
  const clock = parseClock(atStr)
  if (!clock) return dayStart
  return dayStart + (clock.hour * 60 + clock.minute) * 60_000
}

function parseUntil(raw) {
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.getTime() : 0
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const t = Date.parse(raw)
    if (Number.isFinite(t) && t > 0) return t
  }
  return 0
}

function cleanMessage(msg) {
  if (msg === undefined || msg === null) return ''
  return String(msg).replace(/[\r\n]+/g, ' ').trim().slice(0, 240)
}

export function normalizeOutcome(raw) {
  const outcome = VALID_OUTCOMES.has(raw?.outcome) ? raw.outcome : 'failed'
  const credit = Number(raw?.credit)
  const streak = Number(raw?.streak)
  const until = parseUntil(raw?.until)
  const message = cleanMessage(raw?.message)
  return {
    outcome,
    ...(Number.isFinite(credit) && credit > 0 ? {credit} : {}),
    ...(Number.isFinite(streak) && streak > 0 ? {streak: Math.floor(streak)} : {}),
    ...(message ? {message} : {}),
    ...(until > 0 ? {until} : {}),
    ...(raw?.signIn === 'expired' ? {signIn: 'expired'} : {})
  }
}

function claimedOn(rec, day) {
  if (!rec) return false
  if (rec.outcome === 'claimed' && rec.day === day) return true
  return rec.claimedAt > 0 && beijingDay(rec.claimedAt) === day
}

function isProvisional(rec, nowMs = rec?.at ?? 0) {
  if (!rec) return false
  if (!['done', 'inactive', 'ineligible'].includes(rec.outcome)) return false
  if (claimedOn(rec, rec.day)) return false
  return beijingHour(rec.at || nowMs) < SURE_HOUR && !(rec.until > 0)
}

function retryAfter(rec, intervalMs) {
  if (!rec?.offline) return intervalMs
  const tries = Math.max(0, Math.min(5, Number(rec.tries) || 0))
  return Math.min(intervalMs, OFFLINE_BASE_MS * (2 ** tries))
}

function heldUntil(rec, intervalMs) {
  if (!rec || rec.outcome !== 'failed' || !(rec.until > 0)) return 0
  const retry = retryAfter(rec, intervalMs)
  if (!(rec.until > rec.at + retry)) return 0
  return Math.min(rec.until, rec.at + HOLD_MAX_MS)
}

export function isSettled(rec, day, nowMs, {force = false, recheck = false, intervalMs = DEFAULT_INTERVAL_MS} = {}) {
  if (!rec) return false
  if (force) {
    return claimedOn(rec, day)
  }
  const hold = heldUntil(rec, intervalMs)
  if (hold > 0 && nowMs < hold) return true
  if (rec.day !== day) return false
  if (rec.until > 0 && nowMs >= rec.until) return false

  let settled
  if (rec.outcome === 'failed') {
    settled = (nowMs - rec.at) < retryAfter(rec, intervalMs)
  } else {
    settled = true
  }

  if (settled && isProvisional(rec, nowMs)) {
    settled = (nowMs - rec.at) < intervalMs
  }
  if (recheck && settled) {
    const waits = ['captcha', 'own-app', 'action_required', 'ineligible'].includes(rec.outcome)
    if (!waits) {
      if (['claimed', 'done'].includes(rec.outcome) && rec.until > 0) {
        settled = nowMs < rec.until
      } else {
        settled = (nowMs - rec.at) < intervalMs
      }
    }
  }
  return settled
}

function buildPast(prev, day) {
  if (!prev) return []
  const dayMs = Date.parse(day + 'T00:00:00Z')
  if (!Number.isFinite(dayMs)) return []
  const cutoff = new Date(dayMs - PAST_DAYS * DAY_MS).toISOString().slice(0, 10)
  const items = []
  if (prev.day && prev.day < day) {
    items.push({
      day: prev.day,
      outcome: prev.outcome,
      ...(prev.credit > 0 ? {credit: prev.credit} : {}),
      ...(prev.message ? {message: prev.message} : {})
    })
  }
  for (const p of Array.isArray(prev.past) ? prev.past : []) {
    if (!p?.day || p.day >= day || p.day < cutoff) continue
    if (items.length && p.day >= items[items.length - 1].day) continue
    items.push({
      day: p.day,
      outcome: p.outcome,
      ...(p.credit > 0 ? {credit: p.credit} : {}),
      ...(p.message ? {message: p.message} : {})
    })
    if (items.length >= PAST_DAYS) break
  }
  return items
}

function isOfflineError(err) {
  if (!err) return false
  if (typeof err.status === 'number') return false
  const code = String(err.code || err.cause?.code || '')
  if (/^(ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_)/.test(code)) return true
  const msg = String(err.message || err)
  return /fetch failed|network|timeout|aborted|socket hang up|getaddrinfo|econn/i.test(msg)
}

function readState(file) {
  if (!existsSync(file)) return {ok: true, data: {version: 1, accounts: {}, history: []}}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {ok: false, error: 'checkin state file is malformed'}
    }
    const accounts = parsed.accounts && typeof parsed.accounts === 'object' && !Array.isArray(parsed.accounts) ? parsed.accounts : {}
    const history = Array.isArray(parsed.history) ? parsed.history.slice(-MAX_HISTORY) : []
    return {ok: true, data: {version: 1, accounts, history}}
  } catch (e) {
    return {ok: false, error: cleanMessage(e?.message || 'cannot read checkin state')}
  }
}

function writeState(stateDir, file, data) {
  mkdirSync(stateDir, {recursive: true, mode: 0o700})
  const tmp = file + '.' + randomBytes(6).toString('hex')
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', {mode: 0o600, flag: 'wx', flush: true})
  renameSync(tmp, file)
}

function formatShown(rec, nowMs) {
  if (!rec) return null
  return {...rec, again: isProvisional(rec, nowMs)}
}

export function createCheckinManager({
  id,
  stateDir,
  fileName = 'checkin.json',
  intervalMs = Number(process.env.CHECKIN_INTERVAL_MS || DEFAULT_INTERVAL_MS),
  at = process.env.CHECKIN_AT || '',
  jitterMs = Number(process.env.CHECKIN_JITTER_MS || 0),
  enabled = !/^(0|false|off|no)$/i.test(String(process.env.AUTO_CHECKIN ?? 'true')),
  recheck = id === 'qoder' || id === 'qoder-cn',
  now = () => Date.now(),
  log = (msg) => console.error(`[checkin:${id}] ${msg}`)
}) {
  const safeInterval = Number.isFinite(intervalMs) && intervalMs >= 1000 ? Math.floor(intervalMs) : DEFAULT_INTERVAL_MS
  const safeJitter = Number.isFinite(jitterMs) && jitterMs > 0 ? Math.min(Math.floor(jitterMs), 300_000) : 0
  const file = join(stateDir, fileName)
  let queue = Promise.resolve()
  let timer = null
  let lastError = ''

  const serialize = (fn) => {
    const next = queue.then(fn, fn)
    queue = next.catch(() => {})
    return next
  }

  async function runOne(key, fn, {force = false, ignoreGate = force} = {}) {
    return serialize(async () => {
      const nowMs = now()
      const day = beijingDay(nowMs)
      const state = readState(file)
      if (!state.ok) {
        lastError = state.error
        return {account: key, day, at: nowMs, outcome: 'failed', message: state.error, asked: false}
      }
      lastError = ''
      const prev = state.data.accounts[key]
      const gate = checkinGate(nowMs, at)
      if (!ignoreGate && (!prev || prev.day !== day) && nowMs < gate) {
        return prev ? {...formatShown(prev, nowMs), account: key, asked: false, waitingUntil: gate}
          : {account: key, day, at: nowMs, outcome: 'pending', asked: false, waitingUntil: gate}
      }
      if (prev && isSettled(prev, day, nowMs, {force, recheck, intervalMs: safeInterval})) {
        return {...formatShown(prev, nowMs), account: key, asked: false}
      }

      let raw, offline = false
      try {
        raw = await fn()
      } catch (e) {
        offline = isOfflineError(e)
        raw = {outcome: 'failed', message: cleanMessage(e?.message || e)}
      }

      const norm = normalizeOutcome(raw)
      const past = buildPast(prev, day)
      const tries = offline && prev && prev.day === day && prev.offline ? (Number(prev.tries) || 0) + 1 : 0
      const fails = norm.outcome === 'claimed' || norm.outcome === 'done'
        ? 0
        : (prev ? (Number(prev.fails) || 0) + 1 : 1)

      const rec = {
        day,
        at: nowMs,
        outcome: norm.outcome,
        ...(norm.credit ? {credit: norm.credit} : {}),
        ...(norm.streak ? {streak: norm.streak} : {}),
        ...(norm.message ? {message: norm.message} : {}),
        ...(norm.until ? {until: norm.until} : {}),
        ...(norm.signIn ? {signIn: norm.signIn} : {}),
        ...(offline ? {offline: true} : {}),
        ...(tries ? {tries} : {}),
        ...(fails ? {fails} : {}),
        ...(past.length ? {past} : {})
      }

      if (norm.outcome === 'claimed') {
        rec.claimedAt = nowMs
      } else if (prev && claimedOn(prev, day)) {
        rec.claimedAt = prev.claimedAt || prev.at
        if (norm.outcome === 'done') {
          if (!rec.credit && prev.credit) rec.credit = prev.credit
          if (!rec.streak && prev.streak) rec.streak = prev.streak
        }
      }

      state.data.accounts[key] = rec
      state.data.history.push({
        ts: nowMs,
        day,
        account: key,
        outcome: rec.outcome,
        ...(rec.credit ? {credit: rec.credit} : {}),
        ...(rec.streak ? {streak: rec.streak} : {}),
        ...(rec.message ? {message: rec.message} : {}),
        manual: Boolean(force)
      })
      if (state.data.history.length > MAX_HISTORY) {
        state.data.history = state.data.history.slice(-MAX_HISTORY)
      }
      try {
        writeState(stateDir, file, state.data)
      } catch (e) {
        lastError = cleanMessage(e?.message || 'cannot write checkin state')
        log(lastError)
      }
      return {...formatShown(rec, nowMs), account: key, asked: true}
    })
  }

  async function runAll(entries, opts = {}) {
    const results = []
    for (const item of entries) {
      if (!item?.key || typeof item.fn !== 'function') continue
      results.push(await runOne(item.key, item.fn, opts))
    }
    return results
  }

  function status(key) {
    const nowMs = now()
    const day = beijingDay(nowMs)
    const state = readState(file)
    if (!state.ok) {
      return {enabled, day, at: at || null, recheck, error: state.error, accounts: {}, history: []}
    }
    const accounts = {}
    if (key) {
      if (state.data.accounts[key]) accounts[key] = formatShown(state.data.accounts[key], nowMs)
    } else {
      for (const [k, v] of Object.entries(state.data.accounts)) {
        accounts[k] = formatShown(v, nowMs)
      }
    }
    const history = key
      ? state.data.history.filter(h => h.account === key).slice(-20).reverse()
      : state.data.history.slice(-20).reverse()
    return {
      enabled,
      day,
      at: at || null,
      intervalMs: safeInterval,
      recheck,
      ...(lastError ? {error: lastError} : {}),
      accounts,
      history
    }
  }

  function start(getEntries) {
    if (!enabled || timer) return () => {}
    const tick = () => {
      Promise.resolve().then(async () => {
        if (safeJitter > 0) {
          await new Promise(r => setTimeout(r, Math.floor(Math.random() * safeJitter)).unref?.())
        }
        const entries = await getEntries()
        await runAll(entries, {force: false})
      }).catch(e => log(cleanMessage(e?.message || e)))
    }
    tick()
    const tickMs = Math.min(safeInterval, 5 * 60_000)
    timer = setInterval(tick, tickMs)
    timer.unref?.()
    return stop
  }

  function stop() {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  return {runOne, runAll, status, start, stop, file}
}
