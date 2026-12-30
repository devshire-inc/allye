import { Button } from '@v2/ui'
import { CURRENT_SURFACE } from '@v2/ui/current-item'
import { THEME_IDS, THEMES } from '@v2/tokens'

import { useTheme } from '@/hooks/use-theme'

const CONTROL = 'shrink-0 font-mono font-normal coarse:h-ay-tree-row-touch'

/** Every theme as a plain control, applied at once: the end of the phone's list (ALY-267 AC-48). The settings keep their own picker. */
export function ShipThemes() {
  const { themeId, setThemeId } = useTheme()
  return (
    <div role="group" aria-label="Themes" className="flex flex-wrap gap-ay-6">
      {THEME_IDS.map((id) => (
        <Button key={id} variant="secondary" size="sm" aria-pressed={id === themeId} className={id === themeId ? `${CONTROL} ${CURRENT_SURFACE}` : CONTROL} onClick={() => setThemeId(id)}>
          {THEMES[id].name}
        </Button>
      ))}
    </div>
  )
}
