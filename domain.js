export const REMINDERS_PATH = '/api/storage/shared/self-reminders.jsonl'
export const APP_SCHEDULES_PATH = '/api/apps/schedules'

const MILLISECOND_UNIX_THRESHOLD = 100_000_000_000

// The shared JSONL contract stores due_at and created_at as Unix seconds.
// Some producers have historically emitted obvious millisecond values; normalize
// those without rejecting otherwise valid records.
export function normalizeUnixSeconds(value) {
  if (value == null || value === '') return 0
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.abs(n) >= MILLISECOND_UNIX_THRESHOLD ? Math.trunc(n / 1000) : n
}

function normalizeReminder(record) {
  return {
    ...record,
    due_at: normalizeUnixSeconds(record.due_at),
    created_at: normalizeUnixSeconds(record.created_at),
  }
}

// Fold the append-only JSONL: last record per id wins.
export function foldReminders(text) {
  const byId = new Map()
  for (const line of (text || '').split('\n')) {
    const s = line.trim()
    if (!s) continue
    try {
      const r = JSON.parse(s)
      if (r && r.id != null) byId.set(r.id, normalizeReminder(r))
    } catch { /* tolerate a malformed line, keep the rest */ }
  }
  return [...byId.values()]
}

// Derived status: a pending task whose due time has passed is surfaced as
// "Needs Attention" rather than silently sitting active.
export function statusOf(task, now) {
  if (task.status === 'cancelled') return { key: 'cancelled', label: 'Cancelled', tone: 'muted', rank: 3 }
  if (task.status === 'done') return { key: 'done', label: 'Done', tone: 'done', rank: 2 }
  const due = normalizeUnixSeconds(task.due_at) * 1000
  if (due && due <= now) return { key: 'attention', label: 'Needs Attention', tone: 'attention', rank: 0 }
  return { key: 'scheduled', label: 'Scheduled', tone: 'active', rank: 1 }
}

export function sortTasks(tasks, now) {
  return (tasks || [])
    .map((t) => ({ ...t, _s: statusOf(t, now) }))
    .sort((a, b) => (a._s.rank - b._s.rank) || ((a.due_at || Infinity) - (b.due_at || Infinity)))
}

export function summarizeTasks(tasks, now) {
  const sorted = sortTasks(tasks, now)
  return {
    item_count: sorted.length,
    attention_count: sorted.filter((t) => t._s.key === 'attention').length,
    done_count: sorted.filter((t) => t._s.key === 'done').length,
  }
}

export function friendlyLoadError(err, online = true) {
  const raw = String(err?.message || err || 'Could not load tasks')
  const offline = online === false || /failed to fetch|networkerror|network request failed/i.test(raw)
  if (offline) {
    return {
      title: 'Offline',
      message: 'Tasks are unavailable while this app is offline. Reconnect and try again.',
      raw,
      offline: true,
    }
  }
  if (/^load\s+\d+/.test(raw)) {
    return {
      title: "Couldn't load tasks",
      message: 'Task storage did not respond cleanly. Try again in a moment.',
      raw,
      offline: false,
    }
  }
  return {
    title: "Couldn't load tasks",
    message: 'Tasks could not be refreshed. Try again in a moment.',
    raw,
    offline: false,
  }
}

export function friendlyScheduleLoadError(err) {
  const raw = String(err?.message || err || 'Could not load schedules')
  return {
    title: "Couldn't load schedules",
    message: 'Scheduled app jobs could not be refreshed. Try again in a moment.',
    raw,
    offline: /failed to fetch|networkerror|network request failed/i.test(raw),
  }
}

export async function readTasks({ fetchImpl, authHeaders, previousTasks, signal, online }) {
  try {
    const res = await fetchImpl(REMINDERS_PATH, { headers: authHeaders })
    // app_ready is emitted by the component once BOTH reads resolve, so it can
    // carry schedule_count alongside the task counts.
    if (res.status === 404) {
      return { tasks: [], error: null, retained: false }
    }
    if (!res.ok) throw new Error(`load ${res.status}`)
    const text = await res.text()
    const tasks = foldReminders(text)
    // Keep tolerating individual bad lines, but a nonempty log with no
    // usable records cannot confirm that all previously read tasks are gone.
    if (!tasks.length && text.trim()) throw new Error('Task log contains no readable reminders.')
    return { tasks, error: null, retained: false }
  } catch (err) {
    signal?.('error', { message: String(err?.message || err), source: 'load' })
    const fallback = Array.isArray(previousTasks) ? previousTasks : []
    return {
      tasks: fallback,
      error: friendlyLoadError(err, online),
      retained: Array.isArray(previousTasks),
    }
  }
}

function normalizeSchedule(record) {
  if (!record || record.id == null) return null
  const cron = typeof record.cron === 'string' ? record.cron.trim() : ''
  if (!cron) return null
  return {
    id: record.id,
    name: record.name || 'Untitled app',
    slug: record.slug || '',
    cron,
    job: record.job || 'job.sh',
    next_run: record.next_run || null,
    // A timezone-owned schedule is served as a per-minute check (`cron`);
    // its real cadence is `zone_cron` in `timezone`.
    ...(typeof record.zone_cron === 'string' && record.zone_cron.trim() && typeof record.timezone === 'string'
      ? { zone_cron: record.zone_cron.trim(), timezone: record.timezone }
      : {}),
  }
}

export function sortSchedules(schedules) {
  return (schedules || [])
    .map(normalizeSchedule)
    .filter(Boolean)
    .sort((a, b) => String(a.name).localeCompare(String(b.name)) || Number(a.id) - Number(b.id))
}

function fmtHour(minute, hour) {
  const h = Number(hour)
  const m = Number(minute)
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) return null
  const suffix = h >= 12 ? 'PM' : 'AM'
  const displayHour = h % 12 || 12
  return `${displayHour}:${String(m).padStart(2, '0')} ${suffix}`
}

// The step of a `*` or `*/N` cron field, only when its runs are evenly spaced.
// Cron restarts a step at the top of its field (`0 */5 * * *` runs at 20:00
// then 00:00), so only steps that divide the field's period are uniform.
function uniformStep(field, period) {
  if (field === '*') return 1
  const n = Number(/^\*\/(\d+)$/.exec(field)?.[1] || 0)
  return n > 0 && n < period && period % n === 0 ? n : null
}

// A short human label for the common cron shapes; anything else is shown raw.
export function describeCron(expr) {
  const s = String(expr || '').trim()
  const parts = s.split(/\s+/)
  if (parts.length === 5 && parts.slice(1).join(' ') === '* * * *') {
    const step = uniformStep(parts[0], 60)
    if (step === 1) return 'Every minute'
    if (step) return `Every ${step} minutes`
  }
  if (parts.length === 5 && /^\d+$/.test(parts[0]) && Number(parts[0]) < 60 && parts.slice(2).join(' ') === '* * *') {
    const minute = Number(parts[0])
    const past = minute === 0 ? 'on the hour' : `at :${String(minute).padStart(2, '0')}`
    const step = uniformStep(parts[1], 24)
    if (step === 1) return `Hourly ${past}`
    if (step) return `Every ${step} hours ${past}`
  }
  if (parts.length === 5) {
    const time = fmtHour(parts[0], parts[1])
    if (time && parts[2] === '*' && parts[3] === '*') {
      if (parts[4] === '*') return `Daily at ${time}`
      const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
      if (/^[0-6]$/.test(parts[4])) return `${days[Number(parts[4])]}s at ${time}`
    }
  }
  return s || 'Cron schedule'
}

export async function readSchedules({ fetchImpl, authHeaders, previousSchedules, signal }) {
  try {
    const res = await fetchImpl(APP_SCHEDULES_PATH, { headers: authHeaders })
    if (!res.ok) throw new Error(`load schedules ${res.status}`)
    const raw = await res.json()
    if (!Array.isArray(raw)) throw new Error('Expected a list of schedules.')
    const schedules = sortSchedules(raw)
    if (raw.length && !schedules.length) throw new Error('No readable schedules in response.')
    return { schedules, error: null, retained: false }
  } catch (err) {
    signal?.('error', { message: String(err?.message || err), source: 'schedule_load' })
    const fallback = Array.isArray(previousSchedules) ? previousSchedules : []
    return {
      schedules: fallback,
      error: friendlyScheduleLoadError(err),
      retained: Array.isArray(previousSchedules),
    }
  }
}

/** The label for one schedule row: its owning timezone's cadence when it has one. */
export function describeSchedule(schedule) {
  if (schedule?.zone_cron) return `${describeCron(schedule.zone_cron)} (${schedule.timezone})`
  return describeCron(schedule?.cron)
}
