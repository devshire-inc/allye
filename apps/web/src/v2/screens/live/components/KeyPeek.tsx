import { cva } from 'class-variance-authority'
import { useEffect, useMemo, type ComponentType, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Button,
  Dialog,
  DialogClose,
  DialogCloseButton,
  DialogContent,
  DialogTitle,
  Sheet,
  SheetClose,
  SheetCloseButton,
  SheetContent,
  SheetTitle,
} from '@v2/ui'

import { specPath, taskPagePath } from '@/lib/projects/routes'
import type { LiveRun, LiveSpec, LiveSpecTask } from '@/types/live.types'
import { sessionSpecKeys, specLevel, whoIsOnTask } from '../model/derive'
import { clockTime, SHORT_ID_PLACEHOLDER, shortKey } from '../model/format'
import { taskKeyOfSpec, type OpenKey, type PeekTarget } from '../model/peek'
import { safeText } from '../model/safe-text'
import { safeSpecKey, safeTaskKey, taskStatusWord, type StepChip, type TimelineEntry } from '../model/timeline'
import { AgentText } from './AgentText'
import { KeyLink } from './KeyLink'
import { LevelBar } from './LevelBar'
import { Chip } from './StepChips'
import { TASK_VIEWS, TaskGlyph, taskGlyphView } from './TaskGlyph'
import { TaskLine } from './TaskLine'

// Key peek (ALY-259 AC-12, AC-15, AC-24, BR-08, D-43, D-49; LtDesk boards.py:106-150, engine.py:219-245, LtPhone
// peek sheet). A light look at one task or spec of the snapshot: a `@v2/ui` Dialog on desktop (620 wide,
// `live-peek`), the `@v2/ui` Sheet bottom sheet on phones, labelled "Details". Data comes only from the snapshot
// and the session's merged timeline; a key inside the peek REPLACES its content (the caller keeps one target and
// the first opener). Escape, the scrim, ✕ and Close call `onClose`; the opener focus restore is the caller's.
// "Open in Projects" navigates with `specPath`/`taskPagePath` only when the spec's project key and the key pass
// their shapes (the helpers encode them); otherwise there is no Open button.

export interface KeyPeekProps {
  target: PeekTarget | null
  /** The selected session: its steps fill "in this session", its crew "right now". */
  run: LiveRun
  /** Every snapshot run: the sessions on a spec. */
  runs: readonly LiveRun[]
  specs: readonly LiveSpec[]
  /** The session's merged timeline (`mergeTimeline`), newest first. */
  entries: readonly TimelineEntry[]
  compact: boolean
  onOpenKey: OpenKey
  onClose: () => void
}

/** Project key shape (ALY-257 D-06): validated before a path is built. */
const PROJECT_KEY = /^[A-Z][A-Z0-9]{1,9}$/
/** Anchor id shape of `refs` (BR-01, AC-03, D-12, NFR-01, Q-01); anything else is dropped. */
const REF_ID = /^[A-Z]{1,4}-[0-9]{1,4}$/
const REFS_MAX = 12
const DEPS_MAX = 12
const SESSIONS_MAX = 8

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)

/** The Projects path of the target, or null when the project key or the key is not valid. */
function projectsPath(target: PeekTarget, spec: LiveSpec): string | null {
  const projectKey = typeof spec.projectKey === 'string' && PROJECT_KEY.test(spec.projectKey) ? spec.projectKey : null
  if (projectKey === null) return null
  if (target.kind === 'task') {
    const taskKey = safeTaskKey(target.taskKey)
    return taskKey === null ? null : taskPagePath(projectKey, taskKey)
  }
  const specKey = safeSpecKey(target.specKey)
  return specKey === null ? null : specPath(projectKey, specKey)
}

// Status chip (board chipSt): the step chip look in the task view colour.
const statusChip = cva(
  'inline-flex h-ay-24 shrink-0 items-center whitespace-nowrap rounded-ay-8 border bg-ay-bg px-ay-8 font-mono text-ay-xs font-bold',
  {
    variants: {
      view: {
        todo: 'border-ay-m text-ay-m',
        in_progress: 'border-ay-cyan text-ay-cyan',
        in_review: 'border-ay-blue text-ay-blue',
        done: 'border-ay-g text-ay-g',
        blocked: 'border-ay-red text-ay-red',
      },
    },
  },
)

/** The peek's first row (the key and ✕): on the phone it stays in view while the sheet scrolls. */
const peekHead = cva('flex items-center gap-ay-8 font-mono text-ay-sm text-ay-m', {
  variants: { compact: { true: 'sticky top-ay-0 z-10 bg-ay-p py-ay-4', false: '' } },
})

// ---------------------------------------------------------------------------
// "in this session" rows: the session's finished steps and moves on the task (a running step is "right now").

interface SessionRow {
  id: string
  time: string | null
  role: string
  text: ReactNode
  chip: StepChip | null
}

function sessionRows(entries: readonly TimelineEntry[], taskKey: string): SessionRow[] {
  return entries
    .filter((e) => e.taskKey === taskKey && !(e.kind === 'crew' && e.active))
    .map((e) => {
      if (e.kind === 'crew') {
        return {
          id: e.id,
          time: clockTime(e.endedAt ?? e.at),
          role: e.roleLabel,
          text: e.result ? <AgentText text={e.result} /> : (e.template.result ?? e.template.start),
          chip: e.chips[0] ?? null,
        }
      }
      if (e.kind === 'task') {
        return { id: e.id, time: clockTime(e.at), role: 'task', text: `${taskStatusWord(e.from)} → ${taskStatusWord(e.to)}`, chip: null }
      }
      return { id: e.id, time: clockTime(e.at), role: 'Session', text: e.text, chip: e.chip }
    })
}

// ---------------------------------------------------------------------------
// Overlay parts: the Dialog set on desktop, the Sheet set on phones.

interface Parts {
  Title: ComponentType<{ className?: string; children?: ReactNode }>
  Close: ComponentType<{ asChild?: boolean; children?: ReactNode }>
  CloseButton: ComponentType<{ label?: string; className?: string }>
}

const DIALOG_PARTS: Parts = { Title: DialogTitle, Close: DialogClose, CloseButton: DialogCloseButton }
const SHEET_PARTS: Parts = { Title: SheetTitle, Close: SheetClose, CloseButton: SheetCloseButton }

// The h2: board 19/600 (spec 20), phone 17; sans, not the dialog's mono title.
const title = cva('m-ay-0 font-sans font-semibold tracking-normal text-ay-t', {
  variants: {
    kind: { task: 'text-ay-xl', spec: 'text-ay-2xl' },
    compact: { true: 'text-ay-lg', false: '' },
  },
})

interface BodyProps {
  parts: Parts
  spec: LiveSpec
  compact: boolean
  open: string | null
  onOpenProjects: () => void
  onOpenKey: OpenKey
  specs: readonly LiveSpec[]
}

function Footer({ parts, open, onOpenProjects }: Pick<BodyProps, 'parts' | 'open' | 'onOpenProjects'>) {
  return (
    <div className="flex items-center justify-end gap-ay-8 pt-ay-4">
      <parts.Close asChild>
        <Button variant="ghost" size="sm">
          Close
        </Button>
      </parts.Close>
      {open !== null ? (
        <Button variant="primary" size="sm" onClick={onOpenProjects} className="font-mono font-bold">
          Open in Projects ↗
        </Button>
      ) : null}
    </div>
  )
}

function TaskBody({
  parts,
  spec,
  task,
  run,
  entries,
  compact,
  open,
  onOpenProjects,
  onOpenKey,
  specs,
}: BodyProps & { task: LiveSpecTask; run: LiveRun; entries: readonly TimelineEntry[] }) {
  const view = taskGlyphView(task)
  const deps = (Array.isArray(task.dependsOn) ? task.dependsOn : [])
    .map((d) => safeTaskKey(d?.key))
    .filter((k): k is string => k !== null)
    .slice(0, DEPS_MAX)
  const refs = (Array.isArray(task.refs) ? task.refs : []).filter((r) => typeof r === 'string' && REF_ID.test(r)).slice(0, REFS_MAX)
  const who = whoIsOnTask([run])
  const whoNow = own(who, task.key) ? who[task.key] : null
  const rows = sessionRows(entries, task.key)
  return (
    <>
      <span data-touch={compact ? '' : undefined} className={`flex-wrap ${peekHead({ compact })}`}>
        <KeyLink value={spec.key} specs={specs} onOpen={onOpenKey} />
        <span className="min-w-ay-0 truncate">{safeText(spec.title, 80, 'untitled')}</span>
        <span aria-hidden="true">›</span>
        <span className="text-ay-t2">{task.key}</span>
        <span className="flex-1" />
        <parts.CloseButton label="Close details" />
      </span>
      <span className="flex items-start gap-ay-10">
        <span className={`pt-ay-2 ${TASK_VIEWS[view].text}`}>
          <TaskGlyph view={view} />
        </span>
        <parts.Title className={title({ kind: 'task', compact })}>{safeText(task.title, 200, 'untitled')}</parts.Title>
      </span>
      <span className="flex flex-wrap items-center gap-ay-10">
        <span data-status-chip={view} className={statusChip({ view })}>
          {TASK_VIEWS[view].word}
        </span>
        <span className="font-mono text-ay-xs text-ay-m">
          {deps.length > 0 ? `depends on ${deps.map(shortKey).join(', ')}` : 'no dependencies'}
        </span>
        {refs.length > 0 ? <span className="font-mono text-ay-xs text-ay-m">{`refs ${refs.join(' · ')}`}</span> : null}
      </span>
      {whoNow !== null ? <span className="font-mono text-ay-sm text-ay-a">{`▸ ${safeText(whoNow, 48)} right now`}</span> : null}
      <div className="flex flex-col gap-ay-8 border-t border-ay-b pt-ay-12">
        <span className="font-ay-hud text-ay-2xs text-ay-m">
          in this session
        </span>
        {rows.length > 0 ? (
          <ul aria-label="in this session" className="m-ay-0 flex list-none flex-col gap-ay-8 p-ay-0">
            {rows.map((row) => (
              <li
                key={row.id}
                data-entry-id={row.id}
                className={`${compact ? 'live-peek-row-compact' : 'live-peek-row'} items-center gap-x-ay-10 gap-y-ay-4 text-ay-md`}
              >
                <span className="font-mono text-ay-xs text-ay-m">{row.time ?? ''}</span>
                <span className="font-ay-hud text-ay-2xs text-ay-t2">{row.role}</span>
                {compact ? <span className="flex justify-end">{row.chip ? <Chip chip={row.chip} /> : null}</span> : null}
                <span className={`min-w-ay-0 text-ay-t2 ${compact ? 'live-peek-row-text' : ''}`}>{row.text}</span>
                {compact ? null : <span className="flex justify-end">{row.chip ? <Chip chip={row.chip} /> : null}</span>}
              </li>
            ))}
          </ul>
        ) : (
          <span className="text-ay-md text-ay-m">No step of this session touched this task yet.</span>
        )}
      </div>
      <Footer parts={parts} open={open} onOpenProjects={onOpenProjects} />
    </>
  )
}

function SpecBody({ parts, spec, runs, compact, open, onOpenProjects, onOpenKey }: BodyProps & { runs: readonly LiveRun[] }) {
  const { done, total } = specLevel(spec)
  const tasks = spec.tasks.filter((t) => t.status !== 'cancelled')
  const apps = (Array.isArray(spec.apps) ? spec.apps : []).map((a) => safeText(a, 32)).join(', ')
  const sessions = runs
    .filter((r) => sessionSpecKeys(r).includes(spec.key))
    .slice(0, SESSIONS_MAX)
    .map((r) => `${safeText(r.shortId, 32, SHORT_ID_PLACEHOLDER)} · ${safeText(r.agentKind)}`)
  const specKey = spec.key
  const onOpenTask = (taskKey: string, opener: HTMLElement) => onOpenKey({ kind: 'task', specKey, taskKey }, opener)
  return (
    <>
      <span data-touch={compact ? '' : undefined} className={peekHead({ compact })}>
        <span className="text-ay-t2">{spec.key}</span>
        {apps ? <span className="min-w-ay-0 truncate">{`· ${apps}`}</span> : null}
        <span className="flex-1" />
        <parts.CloseButton label="Close details" />
      </span>
      <parts.Title className={title({ kind: 'spec', compact })}>{safeText(spec.title, 200, 'untitled')}</parts.Title>
      <div className="flex items-center gap-ay-10">
        <span className="flex min-w-ay-0 flex-1">
          <LevelBar tasks={spec.tasks} className="h-ay-10" />
        </span>
        <span className="whitespace-nowrap font-ay-hud text-ay-2xs text-ay-t2">{`${done}/${total} tasks done`}</span>
      </div>
      <div className="flex flex-col gap-ay-2 border-t border-ay-b pt-ay-10">
        <span className="pb-ay-4 font-ay-hud text-ay-2xs text-ay-m">tasks</span>
        <ul aria-label="tasks" className="m-ay-0 flex list-none flex-col gap-ay-2 p-ay-0">
          {tasks.map((task) => (
            <TaskLine key={task.key} task={task} openKey={taskKeyOfSpec(task.key, specKey)} onOpen={onOpenTask} density="peek" />
          ))}
        </ul>
      </div>
      {sessions.length > 0 ? (
        <span className="font-mono text-ay-xs text-ay-m">{`sessions on this spec: ${sessions.join(', ')}`}</span>
      ) : null}
      <Footer parts={parts} open={open} onOpenProjects={onOpenProjects} />
    </>
  )
}

export function KeyPeek({ target, run, runs, specs, entries, compact, onOpenKey, onClose }: KeyPeekProps) {
  const navigate = useNavigate()
  const resolved = useMemo(() => {
    if (target === null) return null
    const spec = specs.find((s) => s.key === target.specKey)
    if (!spec) return null
    if (target.kind === 'spec') return { target, spec, task: null }
    const task = Array.isArray(spec.tasks) ? spec.tasks.find((t) => t.key === target.taskKey) : undefined
    return task ? { target, spec, task } : null
  }, [target, specs])

  // A target that left the snapshot (spec or task gone) closes the peek, so the caller restores the focus.
  const gone = target !== null && resolved === null
  useEffect(() => {
    if (gone) onClose()
  }, [gone, onClose])

  const open = resolved !== null
  const path = resolved ? projectsPath(resolved.target, resolved.spec) : null
  const onOpenProjects = () => {
    if (path === null) return
    onClose()
    navigate(path)
  }
  const onOpenChange = (next: boolean) => {
    if (!next) onClose()
  }

  let body: ReactNode = null
  if (resolved) {
    const parts = compact ? SHEET_PARTS : DIALOG_PARTS
    const common = { parts, spec: resolved.spec, compact, open: path, onOpenProjects, onOpenKey, specs }
    body = resolved.task ? (
      <TaskBody {...common} task={resolved.task} run={run} entries={entries} />
    ) : (
      <SpecBody {...common} runs={runs} />
    )
  }

  // aria-label names the overlay "Details"; the h2 is the primitive's title, so no labelledby/describedby.
  if (compact) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        {open ? (
          <SheetContent
            aria-label="Details"
            aria-labelledby={undefined}
            aria-describedby={undefined}
            className="gap-ay-12 bg-ay-p pb-ay-inset-24-bottom"
          >
            <span aria-hidden="true" className="h-ay-4 w-ay-40 shrink-0 self-center rounded-ay-4 bg-ay-b2" />
            {body}
          </SheetContent>
        ) : null}
      </Sheet>
    )
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? (
        <DialogContent aria-label="Details" aria-labelledby={undefined} aria-describedby={undefined} className="live-peek">
          {body}
        </DialogContent>
      ) : null}
    </Dialog>
  )
}
