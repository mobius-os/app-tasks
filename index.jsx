import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { formatDistanceToNow, format } from 'date-fns'
import {
  ArrowRotateCw,
  Calendar,
  TriangleExclamationErrorWarning,
} from '@openai/apps-sdk-ui/components/Icon'
import {
  Alert,
  AppHeader,
  AppIcon,
  AppShell,
  Badge,
  Button,
  ContentContainer,
  EmptyState,
  IconButton,
  List,
  ListRow,
  LoadingState,
  PageHeader,
  Section,
  Stack,
  StatusIndicator,
} from '@mobius/ui'
import { describeSchedule, readSchedules, readTasks, sortTasks, normalizeUnixSeconds, summarizeTasks } from './domain.js'

// Tasks — a viewer for the agent's scheduled check-ins (its "self-reminders":
// the relational follow-ups the Möbius agent schedules for itself, stored append-
// only at /data/shared/self-reminders.jsonl as JSONL records shaped like
// {id,note,status,due_at,created_at}. due_at and created_at are Unix seconds;
// last record per id wins. A mini-app can READ shared storage but not WRITE it,
// and scheduling is owner-only, so rescheduling / cancelling a task is routed
// to the agent via a new chat. The app also reads platform app cron metadata
// to show scheduled app jobs; those rows are read-only here.

// Everything on screen is a part of the Möbius UI Kit; these are the only
// rules of the app's own: plain rows that stay short, a settled check-in that steps
// back, the turning refresh.
const CSS = `
/* Lists are plain rows split by inset hairlines, with no box around them: the
   text stays on the page's line and only the hover wash reaches past it. */
.tk-rows { margin-inline: calc(-1 * var(--m-space-3, 12px)); }
.tk-rows > li { position: relative; }
.tk-rows > li + li::before { content: ''; position: absolute; top: 0; left: var(--m-space-3, 12px); right: var(--m-space-3, 12px);
  border-top: 1px solid var(--border-light, var(--border)); }
.tk-note { margin: 0; font-size: var(--m-text-read, 15px); line-height: var(--m-leading-read, 24px); overflow-wrap: anywhere; }
.tk-done .m-row__title { opacity: 0.62; }
/* In the list a long note or app name stops after three lines (the check-in's
   own screen has all of the note), and a long app slug gives way to the name. */
.tk-rows .m-row__title { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; white-space: normal; }
.tk-rows:not(.tk-facts) .m-row__trail { min-width: 0; }
.tk-rows .m-badge { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
/* Name on the left, value on the right: a long date wraps, the name stays. */
.tk-facts .m-row__text { flex: none; }
.tk-facts .m-row__trail { flex: 1; min-width: 0; max-width: none; justify-content: flex-end; text-align: right; }
.tk-spinning svg { animation: tk-spin 0.9s linear infinite; }
@keyframes tk-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .tk-spinning svg { animation: none; } }
`

// A check-in's state in the kit's words: only an overdue one asks for a look.
const STATE = { attention: 'waiting', done: 'success' }
const isSettled = (s) => s.key === 'done' || s.key === 'cancelled'

function fmtAbs(unixSec) {
  const normalized = normalizeUnixSeconds(unixSec)
  if (!normalized) return '—'
  try { return format(new Date(normalized * 1000), 'MMM d, yyyy · HH:mm') } catch { return '—' }
}
function fmtRel(unixSec) {
  const normalized = normalizeUnixSeconds(unixSec)
  if (!normalized) return ''
  try { return formatDistanceToNow(new Date(normalized * 1000), { addSuffix: true }) } catch { return '' }
}

function emitSignal(name, payload) {
  window.mobius?.signal?.(name, payload)
}

export default function TasksApp({ appId, token }) {
  const [tasks, setTasks] = useState(null) // null = loading
  const [schedules, setSchedules] = useState(null)
  const [error, setError] = useState(null)
  const [scheduleError, setScheduleError] = useState(null)
  // True when the visible tasks came from an earlier successful load and the
  // LAST refresh merely failed to revalidate them. Distinguishes "no tasks,
  // load failed" (full error page) from "genuinely zero tasks, refresh failed"
  // (normal empty state + compact pill) — length alone can't tell those apart.
  const [retained, setRetained] = useState(false)
  // Schedules load independently of tasks; track its retained flag too so an
  // errored schedules fetch is never mistaken for "nothing scheduled".
  const [scheduleRetained, setScheduleRetained] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [selected, setSelected] = useState(null) // task id
  const navRef = useRef(null)
  const tasksRef = useRef(null)
  const schedulesRef = useRef(null)

  const authHeaders = useMemo(() => ({ Authorization: `Bearer ${token}` }), [token])

  const getOnline = useCallback(() => {
    if (window.mobius && typeof window.mobius.online === 'boolean') return window.mobius.online
    if (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') return navigator.onLine
    return true
  }, [])

  // Five triggers can call load() concurrently (mount, 60s interval, focus,
  // online, manual refresh); without a generation guard a slow older response
  // could land after a newer one and paint stale data. Newest wins.
  const loadGenRef = useRef(0)
  const load = useCallback(async () => {
    const gen = ++loadGenRef.current
    setError(null)
    const [result, scheduleResult] = await Promise.all([
      readTasks({
        fetchImpl: fetch,
        authHeaders,
        previousTasks: tasksRef.current,
        signal: emitSignal,
        online: getOnline(),
      }),
      readSchedules({
        fetchImpl: fetch,
        authHeaders,
        previousSchedules: schedulesRef.current,
        signal: emitSignal,
      }),
    ])
    if (gen !== loadGenRef.current) return
    tasksRef.current = result.tasks
    schedulesRef.current = scheduleResult.schedules
    setTasks(result.tasks)
    setSchedules(scheduleResult.schedules)
    setError(result.error)
    setScheduleError(scheduleResult.error)
    setRetained(result.retained)
    setScheduleRetained(scheduleResult.retained)
    setNow(Date.now())

    // Both reads resolved for the winning load — emit launch analytics once.
    emitSignal('app_ready', {
      ...summarizeTasks(result.tasks, Date.now()),
      schedule_count: scheduleResult.schedules.length,
    })
    const hasContent = result.tasks.length > 0 || scheduleResult.schedules.length > 0
    const loadError = result.error || scheduleResult.error
    const loadRetained = result.retained || scheduleResult.retained
    const state = hasContent ? 'populated' : (loadError && !loadRetained) ? 'load_failed' : 'empty'
    emitSignal('list_state', { state })
  }, [authHeaders, getOnline])

  useEffect(() => { load() }, [load])
  // Keep relative times and shared JSONL fresh while visible (shared storage has no subscribe()).
  useEffect(() => {
    const refetchIfVisible = () => {
      setNow(Date.now())
      if (document.visibilityState !== 'hidden') load()
    }
    const onVisibility = () => { if (document.visibilityState === 'visible') refetchIfVisible() }
    const onFocus = () => refetchIfVisible()
    window.addEventListener('focus', onFocus)
    let unsubscribeOnline = null
    if (window.mobius && typeof window.mobius.onOnlineChange === 'function') {
      let sawInitialOnline = false
      unsubscribeOnline = window.mobius.onOnlineChange((online) => {
        if (!sawInitialOnline) { sawInitialOnline = true; return }
        if (online) refetchIfVisible()
      })
    } else {
      window.addEventListener('online', onFocus)
    }
    document.addEventListener('visibilitychange', onVisibility)
    const t = setInterval(refetchIfVisible, 60000)
    return () => {
      window.removeEventListener('focus', onFocus)
      if (unsubscribeOnline) unsubscribeOnline()
      else window.removeEventListener('online', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
      clearInterval(t)
    }
  }, [load])

  async function refresh() { emitSignal('refresh_tapped'); setRefreshing(true); await load(); setRefreshing(false) }

  function askAgent(draft, action) {
    try {
      emitSignal('agent_handoff', { action })
      window.parent.postMessage({ type: 'moebius:new-chat', draft }, window.location.origin)
    } catch (err) {
      emitSignal('error', { message: String(err?.message || err), source: 'handoff' })
    }
  }

  async function openTask(id) {
    const task = sorted.find((t) => t.id === id)
    if (window.mobius?.nav?.open) {
      const handle = window.mobius.nav.open('task-detail', {
        onBack: () => { navRef.current = null; setSelected(null) },
        onForward: () => { navRef.current = handle; setSelected(id) },
      })
      navRef.current = handle
      const outcome = await handle.outcome
      if (navRef.current !== handle) return
      if (outcome.status !== 'owned' && outcome.status !== 'standalone') {
        navRef.current = null
        if (outcome.status === 'error') {
          emitSignal('error', { message: outcome.error || 'Navigation failed', source: 'nav' })
        }
        return
      }
    }
    emitSignal('item_opened', { type: 'task', status: task?._s?.key || task?.status || 'unknown' })
    setSelected(id)
  }
  function closeTask() { try { navRef.current?.close?.() } catch {}; navRef.current = null; setSelected(null) }

  const sorted = useMemo(() => {
    if (!tasks) return []
    return sortTasks(tasks, now)
  }, [tasks, now])
  const scheduledApps = schedules || []

  const attentionCount = useMemo(() => sorted.filter((t) => t._s.key === 'attention').length, [sorted])
  const upcomingCount = useMemo(() => sorted.filter((t) => t._s.key === 'scheduled').length, [sorted])

  const current = selected && tasks ? sorted.find((t) => t.id === selected) : null

  useEffect(() => {
    if (!selected || !tasks) return
    if (!tasks.some((t) => t.id === selected)) closeTask()
  }, [selected, tasks])

  // ---- Detail view ----
  if (current) {
    const s = current._s
    const relative = fmtRel(current.due_at)
    return (
      <AppShell
        header={(
          <AppHeader
            back={{ label: 'Tasks', onClick: closeTask }}
          />
        )}
      >
        <style>{CSS}</style>
        <ContentContainer>
          <PageHeader large title="Check-in" description={<StatusIndicator state={STATE[s.key]} label={s.label} />} />
          <Stack gap={4}>
            <p className="tk-note">{current.note || 'Untitled task'}</p>
            <List className="tk-rows tk-facts" label="Details">
              <ListRow title="Due" trail={`${fmtAbs(current.due_at)}${relative ? ` · ${relative}` : ''}`} />
              <ListRow title="Created" trail={fmtAbs(current.created_at)} />
              <ListRow title="Status" trail={current.status || 'pending'} />
            </List>
            <Stack direction="row" gap={2}>
              {!isSettled(s) && (
                <>
                  <Button onClick={() => askAgent(`Reschedule this check-in: "${current.note}". New timing: `, 'reschedule')}>Ask agent to reschedule</Button>
                  <Button variant="outline" onClick={() => askAgent(`Mark this check-in as done: "${current.note}".`, 'done')}>Mark done</Button>
                  <Button variant="outline" onClick={() => askAgent(`Cancel this scheduled check-in: "${current.note}".`, 'cancel')}>Cancel task</Button>
                </>
              )}
              <Button variant="outline" onClick={() => askAgent(`About my scheduled check-in "${current.note}": `, 'discuss')}>Discuss with agent</Button>
            </Stack>
            <p className="m-section__description">Scheduling lives with your agent — these actions open a chat so it can update the task.</p>
          </Stack>
        </ContentContainer>
      </AppShell>
    )
  }

  // ---- List view ----
  const loading = tasks === null
  // Tasks and schedules load independently; the empty/error/alert gates must
  // consider BOTH so a failed schedules fetch is never shown as "nothing
  // scheduled". anyError surfaces whichever source failed; anyRetained means at
  // least one source is still showing prior data.
  const anyError = error || scheduleError
  const anyRetained = retained || scheduleRetained
  const hasContent = sorted.length > 0 || scheduledApps.length > 0
  return (
    <AppShell
      header={(
        <AppHeader
          title="Tasks"
          icon={<AppIcon name="Tasks" src={appId ? `/api/apps/${appId}/icon?size=64` : undefined} size={34} />}
          actions={(
            <IconButton label="Refresh tasks" icon={<ArrowRotateCw />} onClick={refresh} disabled={refreshing}
              className={refreshing ? 'tk-spinning' : undefined} />
          )}
        />
      )}
    >
      <style>{CSS}</style>
      <ContentContainer>
        {loading && <LoadingState label="Loading tasks…" />}

        {!loading && anyError && !hasContent && !anyRetained && (
          <EmptyState icon={<TriangleExclamationErrorWarning />} title={anyError.title}
            actions={<Button onClick={refresh}>Try again</Button>}>
            {anyError.message}
          </EmptyState>
        )}

        {!loading && (!anyError || anyRetained) && !hasContent && (
          <EmptyState icon={<Calendar />} title="No scheduled tasks">
            When your agent schedules a check-in or app job, it shows up here.
          </EmptyState>
        )}

        <Stack gap={6}>
          {!loading && anyError && (hasContent || anyRetained) && (
            <Alert tone="warning" title={anyError.offline ? 'Offline' : 'Refresh failed'}>{anyError.message}</Alert>
          )}

          {!loading && sorted.length > 0 && (
            <Section title="Self-reminders" actions={attentionCount > 0
              ? <Badge tone="warning">{attentionCount} need{attentionCount === 1 ? 's' : ''} attention</Badge>
              : <Badge>{upcomingCount} upcoming</Badge>}>
              <List className="tk-rows" label="Self-reminders">
                {sorted.map((t) => {
                  const s = t._s
                  const lead = s.key === 'attention' ? 'Was due' : isSettled(s) ? 'Due' : 'Next'
                  const relative = fmtRel(t.due_at)
                  return (
                    <ListRow key={t.id} wrap chevron className={isSettled(s) ? 'tk-done' : undefined}
                      title={t.note || 'Untitled task'}
                      subtitle={(
                        <>
                          <StatusIndicator state={STATE[s.key]} label={s.label} /> · Created {fmtRel(t.created_at) || fmtAbs(t.created_at)}
                          <br />{lead} {fmtAbs(t.due_at)}{relative ? ` · ${relative}` : ''}
                        </>
                      )}
                      onClick={() => openTask(t.id)} />
                  )
                })}
              </List>
            </Section>
          )}

          {!loading && scheduledApps.length > 0 && (
            <Section title="Scheduled apps">
              <List className="tk-rows" label="Scheduled apps">
                {scheduledApps.map((job) => (
                  <ListRow key={job.id} wrap
                    lead={<AppIcon name={job.name || 'App'} src={`/api/apps/${job.id}/icon?size=64`} size={32} />}
                    title={job.name || 'Untitled app'}
                    subtitle={`${describeSchedule(job)} · ${job.job || 'job.sh'}`}
                    trail={<Badge>{job.slug || `app ${job.id}`}</Badge>} />
                ))}
              </List>
            </Section>
          )}
        </Stack>
      </ContentContainer>
    </AppShell>
  )
}
