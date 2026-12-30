import { useAppearance } from "./hooks/use-appearance";
import { SectionHeader } from "./settings-ui";
import { ThemePicker } from "./ThemePicker";

/**
 * Appearance tab (ALY-76.8, S21/S22, AC-07, BR-03, BR-04, D-02): the 26 themes grouped dark and light, applied
 * on selection (the "New UI (beta)" opt-in left with the ALY-78 flip).
 */
export function AppearanceSection({ mobile }: { mobile: boolean }) {
  const { themeId, selectTheme } = useAppearance();

  return (
    <section data-mobile={mobile} className="flex flex-col gap-ay-24">
      <SectionHeader title="Theme" subtitle="Pick a theme. It applies to web, desktop and mobile, and syncs with your account." />
      <ThemePicker themeId={themeId} mobile={mobile} onSelect={selectTheme} />
    </section>
  );
}
