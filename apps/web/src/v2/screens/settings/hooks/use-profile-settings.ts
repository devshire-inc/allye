import { runWithSudoRetry } from "@v2/ui";

import { useSudo } from "@/contexts/sudo.context";
import { useProfile } from "@/hooks/use-profile";
import { profileService } from "@/services/profile.service";
import { holdSignInRedirect } from "@/services/api";

import { leaveAfterPasswordChange } from "../leave-after-password-change";
import type { TChangePasswordRequest, TUserProfile } from "@/types/profile.types";

/**
 * Profile data and its mutations, each through the sudo retry (S10, S11, S13, SE9). The password change calls
 * the service directly, not the shared mutation hook: a mutation would keep both passwords as its variables in
 * the mutation cache.
 */
export function useProfileSettings() {
  const { profile, loading, updateProfile, updateLanguage } = useProfile();
  const { requestSudo } = useSudo();
  return {
    profile,
    loading,
    updateName: (name: string): Promise<unknown> => runWithSudoRetry(() => updateProfile({ name }), requestSudo),
    updateLanguage: (language: TUserProfile["language"]): Promise<unknown> =>
      runWithSudoRetry(() => updateLanguage({ language }), requestSudo),
    // The new password ends this session too (ALY-311): hold the automatic redirect so ours carries the reason.
    changePassword: async (data: TChangePasswordRequest): Promise<unknown> => {
      holdSignInRedirect(true);
      let result: unknown;
      try {
        result = await runWithSudoRetry(() => profileService.changePassword(data), requestSudo);
      } catch (error) {
        holdSignInRedirect(false);
        throw error;
      }
      // released again in case the page stays or comes back with the Back button
      void leaveAfterPasswordChange().finally(() => setTimeout(() => holdSignInRedirect(false), 5000));
      return result;
    },
  };
}
