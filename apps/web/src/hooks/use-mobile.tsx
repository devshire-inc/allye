import { useSyncExternalStore } from "react";

const PHONE_BREAKPOINT = 640;
const TABLET_BREAKPOINT = 1024;

type DeviceType = "phone" | "tablet" | "desktop";

function getDeviceType(width: number): DeviceType {
  if (width < PHONE_BREAKPOINT) return "phone";
  if (width < TABLET_BREAKPOINT) return "tablet";
  return "desktop";
}

let currentDevice: DeviceType =
  typeof window !== "undefined"
    ? getDeviceType(window.innerWidth)
    : "desktop";

const listeners = new Set<() => void>();

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function getSnapshot() {
  return currentDevice;
}

function getServerSnapshot(): DeviceType {
  return "desktop";
}

if (typeof window !== "undefined") {
  window.addEventListener("resize", () => {
    const next = getDeviceType(window.innerWidth);
    if (next !== currentDevice) {
      currentDevice = next;
      listeners.forEach((cb) => cb());
    }
  });
}

export function useDeviceType(): DeviceType {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export function useIsPhone(): boolean {
  return useDeviceType() === "phone";
}

/** Retrocompativel: phone + tablet = mobile (< 1024px) */
export function useIsMobile(): boolean {
  const device = useDeviceType();
  return device === "phone" || device === "tablet";
}
