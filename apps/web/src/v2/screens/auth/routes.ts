import { registerV2Screen } from '@v2/switch/registry'
import { lazyScreen } from '@v2/switch/lazyScreen'
import { ROUTE_IDS } from '@v2/switch/route-ids'

/** Auth area registrations (ALY-77). Public routes: no wrappers, no permission gates (acceptTerms, ALY-244.3, is protected by its App.tsx guard). */
export function v2Registrations(): void {
  registerV2Screen(ROUTE_IDS.login, lazyScreen(() => import('./Login'), { routeId: ROUTE_IDS.login }))
  registerV2Screen(ROUTE_IDS.authCallback, lazyScreen(() => import('./AuthCallback'), { routeId: ROUTE_IDS.authCallback }))
  registerV2Screen(ROUTE_IDS.forgotPassword, lazyScreen(() => import('./ForgotPassword'), { routeId: ROUTE_IDS.forgotPassword }))
  registerV2Screen(ROUTE_IDS.resetPassword, lazyScreen(() => import('./ResetPassword'), { routeId: ROUTE_IDS.resetPassword }))
  registerV2Screen(ROUTE_IDS.acceptInvite, lazyScreen(() => import('./AcceptInvite'), { routeId: ROUTE_IDS.acceptInvite }))
  registerV2Screen(ROUTE_IDS.verifyEmail, lazyScreen(() => import('./VerifyEmail'), { routeId: ROUTE_IDS.verifyEmail }))
  registerV2Screen(ROUTE_IDS.mfaSetup, lazyScreen(() => import('./MfaSetup'), { routeId: ROUTE_IDS.mfaSetup }))
  registerV2Screen(ROUTE_IDS.mfaVerify, lazyScreen(() => import('./MfaVerify'), { routeId: ROUTE_IDS.mfaVerify }))
  registerV2Screen(ROUTE_IDS.oauthConsent, lazyScreen(() => import('./OAuthConsent'), { routeId: ROUTE_IDS.oauthConsent }))
  registerV2Screen(ROUTE_IDS.acceptTerms, lazyScreen(() => import('./AcceptTerms'), { routeId: ROUTE_IDS.acceptTerms }))
  registerV2Screen(ROUTE_IDS.createAccount, lazyScreen(() => import('./CreateAccount'), { routeId: ROUTE_IDS.createAccount }))
  registerV2Screen(ROUTE_IDS.redeemInvite, lazyScreen(() => import('./RedeemInvite'), { routeId: ROUTE_IDS.redeemInvite }))
}
