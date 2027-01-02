import { Button } from '@v2/ui'

import { landingUrl } from '@/lib/landing-url'

export const SIGNUP_CLOSED_TITLE = 'Sign-ups are closed'
export const SIGNUP_CLOSED_SUBTITLE = 'Allye is in a gated alpha, so new accounts need an invitation'

/** What a sign-in shows when nobody has an account with the address and new accounts are closed. */
export function SignupClosed({ onBack }: { onBack: () => void }) {
  return (
    <div className="flex flex-col gap-ay-16">
      <p role="status" className="m-ay-0 rounded-ay-12 border border-ay-b bg-ay-as px-ay-14 py-ay-12 text-ay-md text-ay-g">
        If you're already on the waitlist, hang tight — we'll email you when it's your turn. Not on the list yet?
      </p>
      <Button asChild>
        <a href={landingUrl('/')} target="_blank" rel="noopener noreferrer">
          Join the waitlist
        </a>
      </Button>
      <button
        type="button"
        className="self-center text-ay-sm text-ay-a hover:underline"
        onClick={onBack}
      >
        Back to sign in
      </button>
    </div>
  )
}
