import { Tabs, TabsList, TabsTrigger } from '@v2/ui'

import { parseLiveView, type LiveViewId } from '../model/view'

const VIEWS: readonly LiveViewId[] = ['tree', 'ship']

export interface LiveViewToggleProps {
  value: LiveViewId
  onChange(view: LiveViewId): void
  /** The phone ship's header, as short as a 44 px tab allows: no padding around the tabs on a touch. */
  tight?: boolean
}

/** The Tree | Ship switch of the Live header (ALY-267 D-21): the v2 segmented tabs, in mono. */
export function LiveViewToggle({ value, onChange, tight = false }: LiveViewToggleProps) {
  const pick = (next: string) => {
    const view = parseLiveView(next)
    if (view !== null) onChange(view)
  }
  return (
    <Tabs value={value} onValueChange={pick}>
      <TabsList aria-label="Live view" className={tight ? 'coarse:p-ay-0' : undefined}>
        {VIEWS.map((view) => (
          <TabsTrigger key={view} value={view} className="font-mono coarse:h-ay-tree-row-touch">
            {view}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  )
}
