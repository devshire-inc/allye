import type { CSSProperties } from "react";
import { isMacOS } from "@/lib/desktop";
import { PixelIcon } from "@v2/assets";
import { IconButton } from "@v2/ui";
import { useWindowControls } from "./hooks/use-window-controls";

// TitleBar (ALY-71.10, AC-10, BR-09): Electron-only drag strip with the window controls. Standalone: it
// needs no router, auth, query or v2 provider, so AuthFrame can use it before login. Controls are hidden
// on macOS (native traffic lights), like v1. Outside Electron it renders nothing.
// Deviation: the prototype has no titlebar board; height is the `titlebar` SIZES token (32).

const DRAG = { WebkitAppRegion: "drag" } as CSSProperties;
const NO_DRAG = { WebkitAppRegion: "no-drag" } as CSSProperties;
const BUTTON = "h-ay-titlebar w-ay-40 shrink-0";

export function TitleBar() {
  const { available, isMaximized, minimize, maximize, close } = useWindowControls();
  if (!available) return null;
  const controls = !isMacOS();
  return (
    <div
      role="banner"
      data-testid="v2-titlebar"
      data-app-region="drag"
      style={DRAG}
      className="flex h-ay-titlebar shrink-0 items-center border-b border-ay-b bg-ay-bg"
    >
      <div className="min-w-0 flex-1" style={DRAG} />
      {controls ? (
        <div className="flex items-center" style={NO_DRAG} data-app-region="no-drag">
          <IconButton
            label="Minimize"
            className={BUTTON}
            style={NO_DRAG}
            icon={<PixelIcon name="minus" />}
            onClick={minimize}
          />
          <IconButton
            label={isMaximized ? "Restore" : "Maximize"}
            className={BUTTON}
            style={NO_DRAG}
            icon={<PixelIcon name={isMaximized ? "minimize" : "square"} />}
            onClick={maximize}
          />
          <IconButton
            label="Close"
            className={`${BUTTON} hover:text-ay-red`}
            style={NO_DRAG}
            icon={<PixelIcon name="close" />}
            onClick={close}
          />
        </div>
      ) : null}
    </div>
  );
}
