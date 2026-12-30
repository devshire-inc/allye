import { PixelIcon } from "@v2/assets";
import { Button, Card } from "@v2/ui";

import { InstallSheet } from "@v2/shell/install/InstallSheet";
import { useInstallAction } from "@v2/shell/install/useInstallAction";

import { ICON_INLINE } from "./icon-sizes";
import { PanelLabel, SectionHeader } from "./settings-ui";

// Copy of ALY-272 D-10. `hidden` (Electron, AC-21) renders nothing.
const INSTALLED = "Allye is installed on this device.";
const MANUAL = "Use your browser's menu to install Allye, if it offers it.";

/** "Install app" of Settings -> Devices (ALY-272 AC-17): the same press logic as the phone More row (AC-18). */
export function InstallSection({ mobile }: { mobile: boolean }) {
  const action = useInstallAction();
  if (action.state === "hidden") return null;

  let body;
  if (action.visible) {
    body = (
      <div className={mobile ? "flex" : "flex justify-end"}>
        <Button
          variant="secondary"
          className={mobile ? "w-full" : undefined}
          loading={action.pending}
          leadingIcon={<PixelIcon name="download" size={ICON_INLINE} />}
          onClick={action.onPress}
        >
          {action.label}
        </Button>
      </div>
    );
  } else {
    body = <p className="m-ay-0 text-ay-md text-ay-m">{action.state === "installed" ? INSTALLED : MANUAL}</p>;
  }

  return (
    <section aria-label="Install app" className="flex flex-col gap-ay-14">
      <PanelLabel>INSTALL APP</PanelLabel>
      <SectionHeader title="Install app" subtitle="Add Allye to this device to open it like an app." />
      <Card padding="24" gap="12">
        {body}
      </Card>
      <InstallSheet {...action.sheetProps} />
    </section>
  );
}
