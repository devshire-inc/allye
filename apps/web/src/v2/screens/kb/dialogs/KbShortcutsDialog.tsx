import { Button, Sheet, SheetClose, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@v2/ui'
import { modKeyLabel } from '@/lib/desktop'
import { kbStrings } from '@/lib/kb-strings'
import { paneStrings } from '../pane-strings'
import { useKbDialogs } from '../dialog-store'
import { kbDialogStrings } from './strings'

const t = kbStrings.menus.shortcuts

type Row = { id: string; label: string; keys: string | null }

/** The v1 list with the v2 editor copy (ALY-136: scoped quick switcher, editor palette, dock focus, Link note), then the pane keys (ALY-159). */
function rows(): Row[] {
  const e = t.editor
  const list = t.list.flatMap((shortcut): Row[] => {
    if (shortcut.id === 'quickSwitcher') {
      return [{ ...shortcut, label: e.quickSwitcherOutside }, { id: 'editorPalette', keys: '{mod}+K', label: e.editorPalette }]
    }
    if (shortcut.id === 'toolbar') {
      return [{ ...shortcut, label: e.toolbarDock }, { id: 'linkBubble', keys: null, label: e.linkBubble }]
    }
    return [shortcut]
  })
  return [...list, ...paneStrings.shortcuts]
}

/** The shortcut reference of the KB (AC-04, v1 `KbShortcutSheet`): the same list, `{mod}` per platform. */
export function KbShortcutsDialog() {
  const { close } = useKbDialogs()
  const mod = modKeyLabel()
  return (
    <Sheet open onOpenChange={(open) => !open && close()}>
      <SheetContent padded>
        <SheetHeader>
          <SheetTitle>{t.title}</SheetTitle>
          <SheetDescription>{t.description}</SheetDescription>
        </SheetHeader>
        <ul
          aria-label={t.listLabel}
          className="m-ay-0 flex shrink-0 max-h-ay-listbox-max list-none flex-col gap-ay-2 overflow-y-auto p-ay-0"
        >
          {rows().map((shortcut) => (
            <li key={shortcut.id} className="flex items-center justify-between gap-ay-16 px-ay-4 py-ay-4 text-ay-md text-ay-t2">
              <span>{shortcut.label}</span>
              {shortcut.keys !== null && (
                <kbd className="shrink-0 rounded-ay-4 border border-ay-b bg-ay-r px-ay-6 py-ay-2 font-mono text-ay-xs text-ay-t">
                  {shortcut.keys.replace('{mod}', mod)}
                </kbd>
              )}
            </li>
          ))}
        </ul>
        <p className="text-ay-xs text-ay-m">{t.macOptionNote}</p>
        <SheetFooter>
          <SheetClose asChild>
            <Button variant="secondary">{kbDialogStrings.shortcuts.close}</Button>
          </SheetClose>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
