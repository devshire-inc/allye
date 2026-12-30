import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Composer, type ComposerValues } from '@v2/patterns'
import { useDirtyWork } from '@v2/patterns/shared/dirty-work'
import { toast, toUserError, type UserError } from '@v2/ui'
import { runGuarded } from '@v2/patterns/document/leave-registry'
import { safeKbPath } from '@/components/kb/kb-tree-utils'
import { kbStrings } from '@/lib/kb-strings'
import { KB_TEMPLATES } from '@/lib/kb-templates'
import { useCreateKbPageNode, useKbStandardStructure } from '../kb-dialog-queries'
import { useKbDialogs, type KbDialogRequest } from '../dialog-store'
import { useKbSpaceList } from '../kb-queries'
import { buildKbSpaceEntries } from '../kb-sidebar-state'
import { kbDialogError } from './errors'
import { KbNoticeSheet } from './KbNoticeSheet'
import { kbDialogStrings } from './strings'
import { useKbWritableSpaces, type KbSpaceTarget } from './writable-spaces'

const s = kbDialogStrings.create
const BLANK = 'blank'
const STANDARD = 'standard'
const OPEN = 'open'
const STAY = 'stay'

type CreateRequest = Extract<KbDialogRequest, { kind: 'create' | 'template' }>

/**
 * New note / start from a template (AC-04; prototype KB-New): the Composer pattern (a dialog at md and up,
 * a bottom sheet below) with the title, the space, the "start with" templates and what happens next.
 * `template` fixes the space and drops the blank page; in a project space it adds the standard structure.
 * Rights come from the target space's tree capabilities (`kb.page.create-child`, `kb.space.empty.create`,
 * `kb.page.empty.templates`); a failure is the Composer's one inline error, never a toast.
 */
export function KbCreateDialog({ request }: { request: CreateRequest }) {
  const { close } = useKbDialogs()
  const navigate = useNavigate()
  const spaces = useKbSpaceList(request.spaceKey)
  const createPage = useCreateKbPageNode()
  const standard = useKbStandardStructure()
  const isTemplate = request.kind === 'template'

  const entries = useMemo(() => buildKbSpaceEntries(spaces.data), [spaces.data])
  const candidates = useMemo(
    () => (isTemplate ? entries.all.filter((entry) => entry.key === request.spaceKey) : entries.all),
    [entries, isTemplate, request.spaceKey],
  )
  const targets = useMemo<KbSpaceTarget[]>(
    () =>
      spaces.isSuccess
        ? candidates.map((entry) => ({
            key: entry.key,
            gate: isTemplate
              ? 'kb.page.empty.templates'
              : entry.key === request.spaceKey && request.parentId
                ? 'kb.page.create-child'
                : 'kb.space.empty.create',
          }))
        : [],
    [spaces.isSuccess, candidates, isTemplate, request.spaceKey, request.parentId],
  )
  const { probes, writable, loading } = useKbWritableSpaces(targets)

  const [spaceChoice, setSpaceChoice] = useState('')
  const [title, setTitle] = useState('')
  const [template, setTemplate] = useState<string>(isTemplate ? KB_TEMPLATES[0].id : BLANK)
  const [after, setAfter] = useState<string>(OPEN)
  // A typed title holds the stale-chunk reload back (ALY-292.2, AC-04); the Composer registers its own changes too.
  useDirtyWork(title.trim() !== '')

  const space = writable.includes(spaceChoice)
    ? spaceChoice
    : writable.includes(request.spaceKey)
      ? request.spaceKey
      : (writable[0] ?? '')
  const spaceKind = entries.all.find((entry) => entry.key === space)?.kind

  const submit = async (values: ComposerValues) => {
    const chosen = KB_TEMPLATES.find((candidate) => candidate.id === values.fields.template)
    if (values.fields.template === STANDARD) {
      const outcome = await standard.mutateAsync(space).catch((error: unknown) => {
        throw kbDialogError(error, 'kb.create')
      })
      if (outcome.status === 'denied') {
        throw { title: kbStrings.shell.errors.KB_FORBIDDEN, isUnexpected: false } satisfies UserError
      }
      if (outcome.status === 'partial') {
        const cause = toUserError(outcome.error, { operation: 'kb.create' })
        throw {
          title: kbStrings.create.standardPartial(outcome.created, outcome.failed, cause?.title ?? kbStrings.shell.errors.generic),
          message: cause?.message,
          action: cause?.action,
          isUnexpected: false,
        } satisfies UserError
      }
      toast.success(outcome.created.length === 0 ? s.standardNothing : s.standardDone(outcome.created.length))
      return
    }
    const name = chosen ? kbStrings.create.templates[chosen.id] : ''
    const pageTitle = values.title.trim() || name
    if (!pageTitle) {
      throw { title: s.notCreated, fields: { title: s.titleRequired }, isUnexpected: false } satisfies UserError
    }
    const result = await createPage
      .mutateAsync({
        space,
        parent: space === request.spaceKey ? request.parentId : null,
        title: pageTitle,
        content_md: chosen?.markdown,
      })
      .catch((error: unknown) => {
        throw kbDialogError(error, 'kb.create')
      })
    if (values.fields.after === OPEN) {
      const path = safeKbPath(result.url_path)
      if (path) navigate(path)
    }
  }

  let body
  if (spaces.isError) {
    body = (
      <KbNoticeSheet
        title={s.notAllowedTitle}
        message={kbDialogError(spaces.error, 'kb.spaces').title}
        role="alert"
        onClose={close}
      />
    )
  } else if (spaces.isPending || loading) {
    body = <KbNoticeSheet title={s.loading} message={s.loading} onClose={close} />
  } else if (writable.length === 0) {
    body = <KbNoticeSheet title={s.notAllowedTitle} message={s.notAllowed} role="alert" onClose={close} />
  } else {
    const templateOptions = [
      ...(isTemplate ? [] : [{ value: BLANK, label: s.blank }]),
      ...KB_TEMPLATES.map((candidate) => ({ value: candidate.id, label: kbStrings.create.templates[candidate.id] })),
      ...(isTemplate && spaceKind === 'project' ? [{ value: STANDARD, label: s.standard }] : []),
    ]
    const spaceOptions = writable.map((key) => ({
      value: key,
      label: entries.all.find((entry) => entry.key === key)?.name ?? key,
    }))
    body = (
      <Composer
        open
        onOpenChange={(open) => !open && close()}
        prompt={isTemplate ? s.promptTemplate : s.prompt}
        title={{
          value: title,
          onChange: setTitle,
          label: s.titleLabel,
          placeholder: s.titlePlaceholder,
          required: template === BLANK,
        }}
        fields={[
          ...(!isTemplate && spaceOptions.length > 1
            ? [{ id: 'space', label: s.spaceLabel, options: spaceOptions, value: space, onChange: setSpaceChoice }]
            : []),
          { id: 'template', label: s.templateLabel, options: templateOptions, value: template, onChange: setTemplate },
          ...(template === STANDARD
            ? []
            : [
                {
                  id: 'after',
                  label: s.afterLabel,
                  options: [
                    { value: OPEN, label: s.open },
                    { value: STAY, label: s.stay },
                  ],
                  value: after,
                  onChange: setAfter,
                },
              ]),
        ]}
        submitLabel={isTemplate ? s.submitTemplate : s.submit}
        onSubmit={submit}
        // The Composer asks before discarding what was typed, then this runs (BR-06).
        onNavigate={(path) => void runGuarded(() => navigate(path))}
      />
    )
  }

  return (
    <>
      {probes}
      {body}
    </>
  )
}
