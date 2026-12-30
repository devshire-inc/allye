import { SetMetadata } from '@nestjs/common';

export const REQUIRE_FRESH_REAUTH_KEY = 'requireFreshReauth';
/** ALY-245 D-99: the route needs a re-authentication (password, MFA or provider sign-in) at most 5 minutes old. */
export const RequireFreshReauth = () => SetMetadata(REQUIRE_FRESH_REAUTH_KEY, true);
