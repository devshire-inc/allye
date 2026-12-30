import { SetMetadata } from '@nestjs/common';

export const REQUIRE_SUDO_KEY = 'requireSudo';
export const RequireSudo = () => SetMetadata(REQUIRE_SUDO_KEY, true);
