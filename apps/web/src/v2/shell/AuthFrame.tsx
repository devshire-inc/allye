import type { ReactNode } from "react";
import { TitleBar } from "./TitleBar";

// AuthFrame (ALY-71.10, AC-10): frame for pre-login screens, the title bar on Electron plus a content
// area. Deliberately free of router, auth, query and v2 providers: it must work before login and outside
// a Router. The frame owns the viewport; the title bar renders nothing outside Electron.
// Safe areas (ALY-272.6, AC-13): it is fixed to the screen edges like the AppShell frame and outside it, so it
// pads the four insets itself (`ay-safe-*`, 0 at zero insets) and the login form never sits under a notch.

export interface AuthFrameProps {
  children?: ReactNode;
}

export function AuthFrame({ children }: AuthFrameProps) {
  return (
    <div className="fixed inset-0 flex flex-col bg-ay-bg pb-ay-safe-bottom pl-ay-safe-left pr-ay-safe-right pt-ay-safe-top text-ay-t">
      <TitleBar />
      <div className="min-h-0 flex-1 overflow-auto">{children}</div>
    </div>
  );
}
