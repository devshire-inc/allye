import { KeyboardSensor, type DraggableNode } from "@dnd-kit/core";
import { renderHook } from "@testing-library/react";
import type { PointerEvent as ReactPointerEvent, TouchEvent as ReactTouchEvent } from "react";
import { describe, expect, it, vi } from "vitest";

import { BOARD_KEYBOARD_CODES } from "@/lib/projects/board-dnd";

import { boardSortableKeyboardCoordinates } from "../dnd";
import {
  BoardPointerSensor,
  BoardTouchSensor,
  fromNestedControl,
  KEYBOARD_OPTIONS,
  POINTER_OPTIONS,
  TOUCH_OPTIONS,
  useBoardSensors,
} from "../sensors";

// Board sensors (ALY-70.3, AC-04, BR-04): mouse/pen after 8px, touch after a 250ms press (5px tolerance)
// so a swipe still scrolls, keyboard with the lib codes. jsdom has no layout and no real gestures: the
// constraints and the activator are checked here, full pointer and touch drags in Board.pointer.test.tsx.

function pointerDown(init: { pointerType: string; isPrimary?: boolean; button?: number }, target: EventTarget | null = null) {
  return { target, nativeEvent: { isPrimary: true, button: 0, ...init } } as unknown as ReactPointerEvent;
}

function touchStart(target: EventTarget | null) {
  return { target, nativeEvent: { touches: [{ clientX: 0, clientY: 0 }] } } as unknown as ReactTouchEvent;
}

/** A card frame (the activator node) holding a button, an input and plain text. */
function cardWithControls() {
  const card = document.createElement("div");
  card.setAttribute("role", "button");
  card.tabIndex = 0;
  card.innerHTML = '<span data-text>Title</span><button type="button">Menu <b>⋯</b></button><input aria-label="Note" />';
  document.body.append(card);
  const context = { active: { activatorNode: { current: card } } as unknown as DraggableNode };
  return {
    card,
    context,
    text: card.querySelector("[data-text]")!,
    buttonIcon: card.querySelector("b")!,
    input: card.querySelector("input")!,
  };
}

describe("Board sensors", () => {
  it("uses the pointer (mouse and pen), touch and keyboard sensors with the Board's options", () => {
    const { result } = renderHook(() => useBoardSensors());
    expect(result.current.map((descriptor) => descriptor.sensor)).toEqual([BoardPointerSensor, BoardTouchSensor, KeyboardSensor]);
    expect(result.current.map((descriptor) => descriptor.options)).toEqual([POINTER_OPTIONS, TOUCH_OPTIONS, KEYBOARD_OPTIONS]);
  });

  it("keeps the same sensors across renders (dnd-kit sets sensors up again when they change)", () => {
    const { result, rerender } = renderHook(() => useBoardSensors());
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });

  it("starts a pointer drag after 8px, a touch drag after a 250ms press within 5px", () => {
    expect(POINTER_OPTIONS.activationConstraint).toEqual({ distance: 8 });
    expect(TOUCH_OPTIONS.activationConstraint).toEqual({ delay: 250, tolerance: 5 });
  });

  it("drives the keyboard with the lib codes (Space picks up, Space/Enter drop, Esc cancels) and the Board's arrows", () => {
    expect(KEYBOARD_OPTIONS.keyboardCodes).toBe(BOARD_KEYBOARD_CODES);
    expect(KEYBOARD_OPTIONS.coordinateGetter).toBe(boardSortableKeyboardCoordinates);
  });

  it("the pointer sensor activates for the primary mouse or pen button and leaves touch to the TouchSensor", () => {
    const [{ handler }] = BoardPointerSensor.activators;
    const onActivation = vi.fn();
    expect(handler(pointerDown({ pointerType: "mouse" }), { onActivation })).toBe(true);
    expect(handler(pointerDown({ pointerType: "pen" }), { onActivation })).toBe(true);
    expect(onActivation).toHaveBeenCalledTimes(2);
    expect(handler(pointerDown({ pointerType: "touch" }), { onActivation })).toBe(false);
    expect(handler(pointerDown({ pointerType: "mouse", button: 2 }), { onActivation })).toBe(false);
    expect(handler(pointerDown({ pointerType: "mouse", isPrimary: false }), { onActivation })).toBe(false);
    expect(onActivation).toHaveBeenCalledTimes(2);
  });

  it("a press on a control nested in the card never starts a pointer or touch drag; text and the frame do", () => {
    const { card, context, text, buttonIcon, input } = cardWithControls();
    const [{ handler: pointer }] = BoardPointerSensor.activators;
    const [{ handler: touch }] = BoardTouchSensor.activators;
    const onActivation = vi.fn();
    for (const target of [buttonIcon, input]) {
      expect(pointer(pointerDown({ pointerType: "mouse" }, target), { onActivation }, context)).toBe(false);
      expect(touch(touchStart(target), { onActivation }, context)).toBe(false);
    }
    expect(onActivation).not.toHaveBeenCalled();
    for (const target of [card, text]) {
      expect(pointer(pointerDown({ pointerType: "mouse" }, target), { onActivation }, context)).toBe(true);
      expect(touch(touchStart(target), { onActivation }, context)).toBe(true);
    }
    expect(onActivation).toHaveBeenCalledTimes(4);
    card.remove();
  });

  it("fromNestedControl: a control inside the card or anything outside its DOM; never the card itself or its text", () => {
    const { card, text, buttonIcon, input } = cardWithControls();
    expect(fromNestedControl(buttonIcon, card)).toBe(true);
    expect(fromNestedControl(input, card)).toBe(true);
    expect(fromNestedControl(card, card)).toBe(false);
    expect(fromNestedControl(text, card)).toBe(false);
    // Outside the card's DOM (a React portal bubbling to the frame: a menu item): treated as a control.
    expect(fromNestedControl(document.body, card)).toBe(true);
    expect(fromNestedControl(null, card)).toBe(false);
    expect(fromNestedControl(input, null)).toBe(false);
    card.remove();
  });
});
