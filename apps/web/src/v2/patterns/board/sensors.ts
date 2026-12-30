import {
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DraggableNode,
  type KeyboardSensorOptions,
  type PointerSensorOptions,
  type TouchSensorOptions,
} from "@dnd-kit/core";
import type { PointerEvent as ReactPointerEvent, TouchEvent as ReactTouchEvent } from "react";

import { BOARD_KEYBOARD_CODES } from "@/lib/projects/board-dnd";

import { boardSortableKeyboardCoordinates } from "./dnd";

// Board sensors (ALY-70.3, AC-04, BR-04). Internal, not in the barrel.
// - Mouse and pen: a pointer drag starts after 8px of movement, so a click still opens the card.
// - Touch: a press of 250ms (moving at most 5px meanwhile) starts the drag; a quicker swipe scrolls. The
//   pointer sensor ignores touch pointers, or it would turn every scroll gesture into a drag.
// - Keyboard: Space picks up and drops, Enter also drops, Esc cancels (lib/projects/board-dnd); arrows per
//   boardSortableKeyboardCoordinates. The card frame is the activator node, so Space typed in a control
//   inside the card does not pick it up (dnd-kit checks the event target).
// - A press that starts on a control inside the card (button, link, input, …), or on something portalled
//   out of it (a menu), never starts a drag.

/** Elements that handle their own pointer, touch and key input. */
const CONTROL =
  'a[href], button, input, select, textarea, summary, [contenteditable=""], [contenteditable="true"], [role="button"], [role="link"], [role="checkbox"], [role="switch"], [role="menuitem"], [role="option"], [role="tab"], [role="textbox"], [tabindex]';

/**
 * True when `target` sits in a control nested inside `card` (not the card itself), or outside the card's
 * DOM altogether: an event reaching the card through a React portal (a RowMenu item, a popover) is never
 * the card's own.
 */
export function fromNestedControl(target: EventTarget | null, card: Element | null): boolean {
  if (!card || !(target instanceof Node)) return false;
  if (!card.contains(target)) return true;
  const control = target instanceof Element ? target.closest(CONTROL) : null;
  return control !== null && control !== card && card.contains(control);
}

interface ActivatorContext {
  active: DraggableNode;
}

const activatorOf = (context: ActivatorContext | undefined) => context?.active.activatorNode.current ?? null;

/** A PointerSensor for mouse and pen only: touch pointers are left to the TouchSensor. */
export class BoardPointerSensor extends PointerSensor {
  static activators = [
    {
      eventName: "onPointerDown" as const,
      handler: (event: ReactPointerEvent, options: PointerSensorOptions, context?: ActivatorContext): boolean =>
        event.nativeEvent.pointerType !== "touch" &&
        !fromNestedControl(event.target, activatorOf(context)) &&
        PointerSensor.activators[0].handler(event, options),
    },
  ];
}

/** dnd-kit's TouchSensor, except for presses on a control nested in the card. */
export class BoardTouchSensor extends TouchSensor {
  static activators = [
    {
      eventName: "onTouchStart" as const,
      handler: (event: ReactTouchEvent, options: TouchSensorOptions, context?: ActivatorContext): boolean =>
        !fromNestedControl(event.target, activatorOf(context)) && TouchSensor.activators[0].handler(event, options),
    },
  ];
}

export const POINTER_OPTIONS: PointerSensorOptions = { activationConstraint: { distance: 8 } };
export const TOUCH_OPTIONS: TouchSensorOptions = { activationConstraint: { delay: 250, tolerance: 5 } };
export const KEYBOARD_OPTIONS: KeyboardSensorOptions = {
  coordinateGetter: boardSortableKeyboardCoordinates,
  keyboardCodes: BOARD_KEYBOARD_CODES,
};

/** The Board's sensors (stable option objects, so dnd-kit does not set them up again on every render). */
export function useBoardSensors() {
  return useSensors(
    useSensor(BoardPointerSensor, POINTER_OPTIONS),
    useSensor(BoardTouchSensor, TOUCH_OPTIONS),
    useSensor(KeyboardSensor, KEYBOARD_OPTIONS),
  );
}
