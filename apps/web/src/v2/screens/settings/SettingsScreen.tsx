import { useState } from "react";

import { DotGrid, MonoTitle, Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from "@v2/ui";

import { useIsMobile } from "@/hooks/use-mobile";
import { useProfile } from "@/hooks/use-profile";

import { AppearanceSection } from "./Appearance";
import { DevicesSection } from "./Devices";
import { PlanUsage } from "./PlanUsage";
import { useSettingsTab } from "./hooks/use-settings-tab";
import { useTokens } from "./hooks/use-tokens";
import { ProfileSection } from "./Profile";
import { SecuritySection } from "./Security";
import { parseSettingsTab, SETTINGS_TABS } from "./settings-tabs";
import { TokensSection } from "./Tokens";

/**
 * Settings (ALY-76.7, v1 `pages/Settings.tsx`; artboards Settings and M-Settings). Tabs Tokens, Devices, Profile,
 * Appearance, Security and Plan and usage (ALY-343) mirrored in `?tab=` (`pat`, `devices`, `profile`, `appearance`,
 * `security`, `plan`). Ungated like v1: every role sees every tab. Below 1024 (the shell's binary
 * breakpoint) the tabs become scrollable pills and the create actions go full width. The Appearance and
 * Security bodies are owned by ALY-76.8 and ALY-76.9.
 */
export default function SettingsScreen() {
  const mobile = useIsMobile();
  const [tab, setTab] = useSettingsTab();
  // The queries are observed here only, so a section mounting never refetches an errored query. The
  // loading state shows on the first load only (S2); later refetches are the section's own business.
  const tokens = useTokens();
  const profileLoading = useProfile().loading;
  const settled = !tokens.isLoading && !profileLoading;
  const [ready, setReady] = useState(false);
  if (settled && !ready) setReady(true);
  const loading = !ready;

  const header = (
    <header className="flex animate-ay-rise flex-col gap-ay-10 motion-reduce:animate-none">
      <span className="font-mono text-ay-md text-ay-a">$ account / settings</span>
      <MonoTitle size={mobile ? "4xl" : "5xl"} cursor className="lowercase leading-none">
        settings
      </MonoTitle>
    </header>
  );

  if (loading) {
    return (
      <div className="relative isolate flex flex-col gap-ay-24 p-ay-16 md:px-ay-40 md:py-ay-40">
        {mobile ? null : <DotGrid page className="-z-10" />}
        {header}
        <div role="status" aria-label="Loading..." className="flex flex-col gap-ay-12">
          <Skeleton shape="block" className="max-w-ay-nav" />
          <Skeleton shape="block" />
          <Skeleton shape="block" />
        </div>
      </div>
    );
  }

  return (
    <div className="relative isolate flex flex-col gap-ay-24 p-ay-16 md:px-ay-40 md:py-ay-40">
      {mobile ? null : <DotGrid page className="-z-10" />}
      {header}
      <Tabs value={tab} onValueChange={(next) => setTab(parseSettingsTab(next))} className="flex flex-col gap-ay-24">
        <div className={mobile ? "overflow-x-auto" : undefined}>
          <TabsList variant={mobile ? "pill" : "segmented"} aria-label="Settings">
            {SETTINGS_TABS.map(({ id, label }) => (
              <TabsTrigger key={id} value={id}>
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        <TabsContent value="pat">
          <TokensSection mobile={mobile} tokens={tokens} />
        </TabsContent>
        <TabsContent value="devices">
          <DevicesSection mobile={mobile} />
        </TabsContent>
        <TabsContent value="profile">
          <ProfileSection mobile={mobile} />
        </TabsContent>
        <TabsContent value="appearance">
          <AppearanceSection mobile={mobile} />
        </TabsContent>
        <TabsContent value="security">
          <SecuritySection mobile={mobile} />
        </TabsContent>
        <TabsContent value="plan">
          <PlanUsage mobile={mobile} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
