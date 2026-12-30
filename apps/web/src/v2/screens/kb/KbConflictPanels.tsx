import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Button, Card, toast } from '@v2/ui'
import {
  clearKbRecovery,
  purgeKbRecoveryOfOthers,
  readKbRecovery,
  type KbConflictView,
  type KbPageSession,
  type KbRecoveryIdentity,
} from '@/components/kb/editor/page-context'
import { sameMarkdown } from '@/lib/markdown-normalize'
import { kbStrings } from '@/lib/kb-strings'

/**
 * Recovery and conflict panels of the open page (ALY-73.4; AC-02, AC-13), rebuilt on v2 primitives from
 * v1's `KbPageView` panels. They are passed to `Document`'s `bodyBefore`, so they sit in the doc column
 * right above the body. Every sentence is KB copy (`kbStrings.editor`); the texts shown are the user's
 * own and the page's, rendered as text only.
 */

const t = kbStrings.editor

/** The page text (or the user's) shown verbatim, scrolling when long. */
function TextBlock({ children }: { children: string }) {
  return (
    <pre className="m-ay-0 max-h-ay-listbox-max overflow-auto whitespace-pre-wrap break-words rounded-ay-8 border border-ay-b bg-ay-bg p-ay-8 font-mono text-ay-xs text-ay-t">
      {children}
    </pre>
  )
}

interface RecoveredTextProps {
  pageId: string
  /** The page text the editor opened with: a recovery equal to it is not offered. */
  currentMd: string
  identity: KbRecoveryIdentity | null
  /** The entry was shown: the session may now treat it as seen. */
  onSeen: () => void
}

/** Unsaved text of an earlier visit (conflict, offline, rejected): copy it back by hand, then dismiss. */
export function KbRecoveredText({ pageId, currentMd, identity, onSeen }: RecoveredTextProps) {
  const [entry, setEntry] = useState(() => {
    purgeKbRecoveryOfOthers(identity)
    const found = readKbRecovery(pageId, identity)
    if (!found) return null
    if (found.text.trim() === '' || sameMarkdown(found.text, currentMd)) {
      // Already what the page says: nothing to recover, and it must not resurface.
      clearKbRecovery(pageId)
      return null
    }
    return found
  })
  useEffect(() => {
    if (entry) onSeen()
  }, [entry, onSeen])
  if (!entry) return null
  return (
    <Card role="region" aria-label={t.recoveredTitle} padding="12" gap="6" tone="panel">
      <h2 className="m-ay-0 text-ay-base font-semibold">{t.recoveredTitle}</h2>
      <p className="m-ay-0 text-ay-sm text-ay-m">{t.recoveredHelp}</p>
      <TextBlock>{entry.text}</TextBlock>
      <div className="flex gap-ay-8">
        <Button
          type="button"
          size="sm"
          onClick={() => {
            void navigator.clipboard
              .writeText(entry.text)
              .then(() => toast.success(t.recoveredCopied))
              .catch(() => toast.error(t.linkCopyFailed))
          }}
        >
          {t.copyRecovered}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => {
            clearKbRecovery(pageId)
            setEntry(null)
          }}
        >
          {t.dismissRecovered}
        </Button>
      </div>
    </Card>
  )
}

type BlockConflictView = Extract<KbConflictView, { kind: 'block' }>
type StaleConflictView = Extract<KbConflictView, { kind: 'stale' }>

function ConflictFrame({ help, children }: { help: string; children: ReactNode }) {
  return (
    <section
      role="alert"
      aria-label={t.conflictTitle}
      className="flex flex-col gap-ay-8 rounded-ay-16 border border-ay-warn bg-ay-p p-ay-12"
    >
      <h2 className="m-ay-0 text-ay-base font-semibold">{t.conflictTitle}</h2>
      <p className="m-ay-0 text-ay-sm text-ay-m">{help}</p>
      {children}
    </section>
  )
}

function BlockConflict({ session, conflict }: { session: KbPageSession; conflict: BlockConflictView }) {
  const [choices, setChoices] = useState<Array<'mine' | 'theirs' | null>>(() => conflict.blocks.map(() => null))
  const complete = choices.every((choice) => choice !== null)
  return (
    <ConflictFrame help={t.blockConflictHelp}>
      <ol className="m-ay-0 flex list-none flex-col gap-ay-12 p-ay-0">
        {conflict.blocks.map((block, index) => (
          <li key={`${block.base_index}-${index}`} className="flex flex-col gap-ay-6">
            <p className="m-ay-0 text-ay-sm font-semibold">{t.blockLabel.replace('{n}', String(index + 1))}</p>
            <div className="grid gap-ay-8 md:grid-cols-2">
              {(['mine', 'theirs'] as const).map((side) => (
                <div key={side} className="flex flex-col gap-ay-6">
                  <span className="text-ay-sm text-ay-m">{t[side]}</span>
                  <TextBlock>{block[side] ?? t.removed}</TextBlock>
                  <Button
                    type="button"
                    size="sm"
                    variant={choices[index] === side ? 'primary' : 'secondary'}
                    aria-pressed={choices[index] === side}
                    onClick={() => setChoices((prev) => prev.map((choice, i) => (i === index ? side : choice)))}
                  >
                    {side === 'mine' ? t.keepMine : t.keepTheirs}
                  </Button>
                </div>
              ))}
            </div>
          </li>
        ))}
      </ol>
      <div>
        <Button
          type="button"
          size="sm"
          disabled={!complete}
          onClick={() => void session.resolveBlocks(choices.map((choice) => choice ?? 'theirs'))}
        >
          {t.applyResolution}
        </Button>
      </div>
    </ConflictFrame>
  )
}

function StaleConflict({ session, conflict }: { session: KbPageSession; conflict: StaleConflictView }) {
  return (
    <ConflictFrame help={t.staleConflictHelp}>
      <div className="grid gap-ay-8 md:grid-cols-2">
        <div className="flex flex-col gap-ay-6">
          <span className="text-ay-sm text-ay-m">{t.localVersion}</span>
          <TextBlock>{conflict.local}</TextBlock>
          <Button type="button" size="sm" variant="secondary" onClick={() => void session.resolveStale('mine')}>
            {t.replaceWithMine}
          </Button>
        </div>
        <div className="flex flex-col gap-ay-6">
          <span className="text-ay-sm text-ay-m">{t.currentVersion}</span>
          <TextBlock>{conflict.current}</TextBlock>
          <Button type="button" size="sm" onClick={() => void session.resolveStale('current')}>
            {t.useCurrent}
          </Button>
        </div>
      </div>
    </ConflictFrame>
  )
}

/** The conflict of the session, if any: per-part choices (block) or whole-text choice (stale). */
export function KbConflictPanel({ session }: { session: KbPageSession }) {
  const conflict = useSyncExternalStore(session.subscribe, session.getConflict, session.getConflict)
  if (!conflict) return null
  return conflict.kind === 'block' ? (
    <BlockConflict key={conflict.revision} session={session} conflict={conflict} />
  ) : (
    <StaleConflict session={session} conflict={conflict} />
  )
}
