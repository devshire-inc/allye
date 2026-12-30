import { memo, useCallback, useMemo, useState } from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@v2/ui'
import { FOCUS_RING } from '@v2/ui/focus'

import type { LiveRun, LiveSpec } from '@/types/live.types'
import { sessionSpecs, specLevel, workingOnKey } from '../model/derive'
import { taskKeyOfSpec, type OpenKey } from '../model/peek'
import { safeText } from '../model/safe-text'
import { KeyLink } from './KeyLink'
import { TaskLine } from './TaskLine'

// Session tasks (ALY-264 AC-30; LtTreeDesk v149 aside "session tasks"; ALY-259 AC-11, AC-22, BR-06, D-42): the
// compact list of the desktop right column, one `TaskLine` per task (glyph, short key, title, status). Only the
// selected session's specs, the working-on spec first (AC-06 v4) and the default tab, then `runSpecKeys` order: never
// specs of another run (the old waves bug). Hidden without a readable spec (the card already says "no spec") and on
// the phone, where tasks live only in the tree (no session-tasks sheet). Two or more specs: one tab per
// spec (key and d/t) plus the "tabs" / "stacked" Layout group, state of this component, which the session view
// remounts per run (`key={run.id}`), so a session switch resets them. Cancelled tasks are left out, as in `specLevel`.

type Layout = 'tabs' | 'stacked'

export interface SessionTasksProps {
  run: LiveRun
  /** The snapshot specs; only the session's own keys (`runSpecKeys`) are shown. */
  specs: readonly LiveSpec[]
  /** Phone density: renders nothing (tasks live only in the tree, AC-30). */
  compact: boolean
  onOpenKey: OpenKey
}

/** `KEY d/t · KEY d/t` over the session's specs. */
function summaryOf(specs: readonly LiveSpec[]): string {
  return specs
    .map((spec) => {
      const { done, total } = specLevel(spec)
      return `${spec.key} ${done}/${total}`
    })
    .join(' · ')
}

/**
 * The session's readable specs with the working-on spec first (ALY-264 AC-06 v4: the strong binding, else
 * `specKeys[0]`; a spec the session only read never takes over), then the others in `runSpecKeys` order. A readable
 * working-on spec that `specKeys` does not carry is still listed (LtTreeDesk lists the working-on spec's tasks).
 */
function sessionSpecsWorkingFirst(specs: readonly LiveSpec[], run: LiveRun): LiveSpec[] {
  const list = sessionSpecs({ specs }, run)
  const key = workingOnKey(run)
  const working = key === null ? undefined : (list.find((s) => s.key === key) ?? specs.find((s) => s.key === key))
  return working === undefined ? list : [working, ...list.filter((s) => s !== working)]
}

/** One spec of the session: its task lines; `head` adds the key link (stacked layout, where several groups show). */
const SpecGroup = memo(function SpecGroup({
  spec,
  specs,
  head,
  onOpenKey,
}: {
  spec: LiveSpec
  specs: readonly LiveSpec[]
  head: boolean
  onOpenKey: OpenKey
}) {
  const specKey = spec.key
  const onOpen = useCallback(
    (taskKey: string, opener: HTMLElement) => onOpenKey({ kind: 'task', specKey, taskKey }, opener),
    [onOpenKey, specKey],
  )
  return (
    <div data-spec={safeText(spec.key)} className="flex min-w-ay-0 flex-col gap-ay-4">
      {head ? <KeyLink value={spec.key} specs={specs} onOpen={onOpenKey} className="self-start text-ay-sm" /> : null}
      <ul className="m-ay-0 flex list-none flex-col p-ay-0">
        {spec.tasks
          .filter((t) => t.status !== 'cancelled')
          .map((task) => (
            <TaskLine key={task.key} task={task} openKey={taskKeyOfSpec(task.key, specKey)} onOpen={onOpen} density="column" />
          ))}
      </ul>
    </div>
  )
})

// Spec tab (ALY-259 board waves.tabs): h32, px 12, radius 9 -> 8, mono 12, gap 8; on = border b2, bg as, a; off = b, p, t2.
const TAB =
  'h-ay-32 gap-ay-8 rounded-ay-8 border-ay-b bg-ay-p px-ay-12 font-mono text-ay-sm text-ay-t2 data-[state=active]:border-ay-b2 data-[state=active]:bg-ay-as data-[state=active]:font-normal data-[state=active]:text-ay-a'
// Layout segment (board segBtn): mono 11, h26 -> 24, px 9 -> 8, radius 7 -> 8.
const SEGMENT = `inline-flex h-ay-24 items-center rounded-ay-8 border px-ay-8 font-mono text-ay-xs ${FOCUS_RING}`

interface BodyProps {
  mine: readonly LiveSpec[]
  specs: readonly LiveSpec[]
  tab: string
  layout: Layout
  onTab: (key: string) => void
  onLayout: (layout: Layout) => void
  onOpenKey: OpenKey
}

/** Tabs row (2+ specs) and the groups: the active tab's group, or every group when stacked or with one spec. */
function TasksBody({ mine, specs, tab, layout, onTab, onLayout, onOpenKey }: BodyProps) {
  const stacked = layout === 'stacked'
  const group = (spec: LiveSpec) => (
    <SpecGroup key={spec.key} spec={spec} specs={specs} head={stacked && mine.length > 1} onOpenKey={onOpenKey} />
  )
  if (mine.length < 2) return <>{mine.map(group)}</>
  const active = mine.find((s) => s.key === tab) ?? mine[0]
  return (
    // Stacked: no tab is on (board `on = k === tab && wv !== 'stack'`); picking a tab goes back to tabs.
    <Tabs value={stacked ? '' : active.key} onValueChange={onTab} className="flex min-w-ay-0 flex-col gap-ay-8">
      <div className="flex min-w-ay-0 flex-wrap items-center gap-ay-8">
        <TabsList variant="pill" aria-label="Session specs" className="flex-wrap">
          {mine.map((spec) => {
            const { done, total } = specLevel(spec)
            return (
              <TabsTrigger key={spec.key} value={spec.key} className={TAB}>
                <span className="font-bold">{spec.key}</span>
                <span className="font-ay-hud text-ay-2xs">{`${done}/${total}`}</span>
              </TabsTrigger>
            )
          })}
        </TabsList>
        <div role="group" aria-label="Layout" className="flex gap-ay-2 rounded-ay-8 border border-ay-b p-ay-2">
          {(['tabs', 'stacked'] as const).map((value) => {
            const on = layout === value
            return (
              <button
                key={value}
                type="button"
                aria-pressed={on}
                onClick={() => onLayout(value)}
                className={`${SEGMENT} ${on ? 'border-ay-b2 bg-ay-as text-ay-a' : 'border-transparent bg-transparent text-ay-m'}`}
              >
                {value}
              </button>
            )
          })}
        </div>
      </div>
      {stacked ? (
        <div className="flex min-w-ay-0 flex-col gap-ay-12">{mine.map(group)}</div>
      ) : (
        <TabsContent value={active.key} className="flex min-w-ay-0 flex-col">
          {group(active)}
        </TabsContent>
      )}
    </Tabs>
  )
}

export function SessionTasks({ run, specs, compact, onOpenKey }: SessionTasksProps) {
  const mine = useMemo(() => sessionSpecsWorkingFirst(specs, run), [specs, run])
  const [chosen, setChosen] = useState<string | null>(null)
  const [layout, setLayout] = useState<Layout>('tabs')
  // A chosen spec the session no longer has is dropped: the working-on spec (first) is active.
  if (chosen !== null && !mine.some((s) => s.key === chosen)) setChosen(null)
  const onTab = useCallback((key: string) => {
    setChosen(key)
    setLayout('tabs')
  }, [])
  if (compact || mine.length === 0) return null

  return (
    // LtTreeDesk aside: 330 wide (`--ay-live-tasks-col`); the section gap 8, padding 14/16, radius 16, bg p, border b;
    // the h2 HUD 12 (`text-ay-sm`) regular; the `KEY d/t` summary (mono 11, `text-ay-xs`) is kept beside it.
    <section
      aria-label="Session tasks"
      data-density="desk"
      className="live-tasks-col flex min-w-ay-0 flex-col gap-ay-8 rounded-ay-16 border border-ay-b bg-ay-p px-ay-16 py-ay-14"
    >
      <div className="flex min-w-ay-0 flex-wrap items-baseline gap-x-ay-10 gap-y-ay-4">
        <h2 className="m-ay-0 font-ay-hud text-ay-sm font-normal text-ay-t">session tasks</h2>
        <span className="min-w-ay-0 font-mono text-ay-xs text-ay-m">{summaryOf(mine)}</span>
      </div>
      <TasksBody
        mine={mine}
        specs={specs}
        tab={chosen ?? mine[0].key}
        layout={layout}
        onTab={onTab}
        onLayout={setLayout}
        onOpenKey={onOpenKey}
      />
    </section>
  )
}
