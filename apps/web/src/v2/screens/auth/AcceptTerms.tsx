import { Button } from '@v2/ui'

import { useAcceptTerms } from './hooks/use-accept-terms'
import { useLegalVersions } from './hooks/use-legal-versions'
import { TERMS_LOAD_FAILED_MESSAGE } from './lib/terms-error'
import { AuthScreen } from './AuthScreen'
import { TermsCheckbox } from './TermsCheckbox'

// Accept-terms screen (ALY-244.3, AC-05, AC-07, D-87, D-89). Protected, outside the shell. The versions shown
// come only from the legal versions GET (BR-03). Sign out is always available. Errors render inline.

export default function AcceptTerms() {
  const legal = useLegalVersions()
  const { checked, setChecked, error, submitting, canSubmit, submit, signOut } = useAcceptTerms(legal)
  const loadFailed = legal.status === 'error'

  return (
    <AuthScreen title="Review our updated terms" subtitle="Accept the Terms of Use and Privacy Policy to keep using Allye.">
      <form
        className="flex flex-col gap-ay-16"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <TermsCheckbox
          checked={checked}
          onCheckedChange={setChecked}
          disabled={legal.status !== 'ready' || submitting}
          error={error}
        />
        {loadFailed ? (
          <div role="alert" className="flex flex-col gap-ay-8 text-ay-sm text-ay-err">
            <p className="m-ay-0">{TERMS_LOAD_FAILED_MESSAGE}</p>
            <Button type="button" variant="secondary" onClick={() => void legal.refetch()}>
              Try again
            </Button>
          </div>
        ) : null}
        <Button type="submit" disabled={!canSubmit} aria-busy={submitting || undefined}>
          Accept and continue
        </Button>
        <Button type="button" variant="ghost" onClick={signOut}>
          Sign out
        </Button>
      </form>
    </AuthScreen>
  )
}
