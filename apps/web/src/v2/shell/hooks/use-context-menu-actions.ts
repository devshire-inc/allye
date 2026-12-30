import { useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTheme } from '@/hooks/use-theme'
import { isDesktop } from '@/lib/desktop'
import { runGuarded } from '@v2/patterns/document/leave-registry'
import { toast } from '@v2/ui'

export type ContextMenuIcon =
  | 'back' | 'forward' | 'reload' | 'dashboard' | 'link' | 'external' | 'light' | 'dark' | 'system'

export interface ContextMenuAction {
  id: string
  label: string
  icon: ContextMenuIcon
  onSelect: () => void
  /** Renders a separator before this item. */
  separatorBefore?: boolean
  /** Selected state, for the theme options. */
  checked?: boolean
  /** Sub-items (the Theme submenu). */
  children?: ContextMenuAction[]
}

/** The default app context menu (today's v1 items) as data + handlers. */
export function useContextMenuActions(): ContextMenuAction[] {
  const navigate = useNavigate()
  const { theme, setTheme } = useTheme()
  const desktop = isDesktop()

  return useMemo(() => {
    const items: ContextMenuAction[] = [
      { id: 'back', label: 'Back', icon: 'back', onSelect: () => navigate(-1) },
      { id: 'forward', label: 'Forward', icon: 'forward', onSelect: () => navigate(1) },
      { id: 'reload', label: 'Reload', icon: 'reload', onSelect: () => window.location.reload() },
      { id: 'dashboard', label: 'Dashboard', icon: 'dashboard', separatorBefore: true, onSelect: () => void runGuarded(() => navigate('/')) },
      {
        id: 'copy-link',
        label: 'Copy page link',
        icon: 'link',
        separatorBefore: true,
        onSelect: () => {
          void navigator.clipboard.writeText(window.location.href)
          toast.success('Link copied!')
        },
      },
    ]
    if (desktop) {
      items.push({
        id: 'open-in-browser',
        label: 'Open in browser',
        icon: 'external',
        onSelect: () => {
          window.open(window.location.href, '_blank', 'noopener,noreferrer')
        },
      })
    }
    const themeIcon: ContextMenuIcon = theme === 'dark' ? 'dark' : theme === 'light' ? 'light' : 'system'
    items.push({
      id: 'theme',
      label: 'Theme',
      icon: themeIcon,
      separatorBefore: true,
      onSelect: () => {},
      children: (['light', 'dark', 'system'] as const).map((t) => ({
        id: `theme-${t}`,
        label: t === 'light' ? 'Light' : t === 'dark' ? 'Dark' : 'System',
        icon: t,
        checked: theme === t,
        onSelect: () => setTheme(t),
      })),
    })
    return items
  }, [navigate, theme, setTheme, desktop])
}
