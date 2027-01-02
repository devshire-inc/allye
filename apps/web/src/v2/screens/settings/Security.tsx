import { DeleteAccountCard } from "./DeleteAccountCard";
import { MfaCard } from "./MfaCard";
import { OAuthGrants } from "./OAuthGrants";
import { SignOutEverywhereCard } from "./SignOutEverywhereCard";

/**
 * Security tab (S18 to S20, AC-08): two-factor authentication (enable, disable), the connected MCP
 * applications (OAuth grants) and the end of every sign-in at once. There is no browser-session list.
 * SettingsScreen imports only the `SecuritySection` name.
 */
export function SecuritySection({ mobile }: { mobile: boolean }) {
  return (
    <div className="flex flex-col gap-ay-24">
      <MfaCard mobile={mobile} />
      <OAuthGrants mobile={mobile} />
      <SignOutEverywhereCard mobile={mobile} />
      <DeleteAccountCard />
    </div>
  );
}
