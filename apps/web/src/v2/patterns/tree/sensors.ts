import {
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type PointerSensorOptions,
  type TouchSensorOptions,
} from "@dnd-kit/core";
import type { PointerEvent as ReactPointerEvent } from "react";

// Tree sensors (ALY-73.19). Mouse and pen start a drag after 6px; a touch starts it after a 250ms press (the
// pointer sensor ignores touch pointers or every scroll gesture would become a drag). Keyboard moves are
// Alt+Arrow handled by the Tree itself (no dnd-kit keyboard sensor: the tree is virtualized and rows move
// in a flat list, so the intent is computed from the neighbouring rows).

class TreePointerSensor extends PointerSensor {
  static activators = [
    {
      eventName: "onPointerDown" as const,
      handler: (event: ReactPointerEvent, options: PointerSensorOptions): boolean =>
        event.nativeEvent.pointerType !== "touch" && PointerSensor.activators[0].handler(event, options),
    },
  ];
}

const POINTER_OPTIONS: PointerSensorOptions = { activationConstraint: { distance: 6 } };
const TOUCH_OPTIONS: TouchSensorOptions = { activationConstraint: { delay: 250, tolerance: 5 } };

export function useTreeSensors() {
  return useSensors(useSensor(TreePointerSensor, POINTER_OPTIONS), useSensor(TouchSensor, TOUCH_OPTIONS));
}
