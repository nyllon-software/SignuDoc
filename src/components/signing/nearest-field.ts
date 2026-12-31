import type { MouseEvent as ReactMouseEvent } from "react";

/** How far beside a box a finger may land and still mean it, in pixels. */
const NEAR_TAP_REACH = 12;

type Box = { bottom: number; left: number; right: number; top: number };

/**
 * Which box a tap at this point means: the nearest one within reach, or
 * null. On a tie the later one wins, as the one drawn on top does.
 */
export function findNearestBox(
  boxes: readonly Box[],
  point: { x: number; y: number },
  reach = NEAR_TAP_REACH,
): number | null {
  let nearest: number | null = null;
  let nearestDistance = reach;

  boxes.forEach((box, index) => {
    const distance = Math.hypot(
      Math.max(box.left - point.x, 0, point.x - box.right),
      Math.max(box.top - point.y, 0, point.y - box.bottom),
    );

    if (distance <= nearestDistance) {
      nearest = index;
      nearestDistance = distance;
    }
  });

  return nearest;
}

// What a text, number or dropdown field shows on the page: a button that
// opens its dialog when the box is too small to type in, and the input
// itself when it is not.
const TYPED_CONTROL = [
  "button[aria-haspopup='dialog']",
  "input:not([type='checkbox']):not([type='radio'])",
  "select",
].join(", ");

/**
 * A box on the page can be a few millimetres tall on a phone, so a tap that
 * just misses opens the nearest field that is typed in.
 */
export function openNearestField(event: ReactMouseEvent<HTMLElement>): void {
  if (
    !window.matchMedia("(pointer: coarse)").matches ||
    !(event.target instanceof Element) ||
    // React passes on clicks from a dialog opened by a field in here, though
    // the dialog is drawn elsewhere on the page. They are not taps on it.
    !event.currentTarget.contains(event.target) ||
    event.target.closest("[data-signing-field='true']")
  ) {
    return;
  }

  const controls = [
    ...event.currentTarget.querySelectorAll<HTMLElement>(
      "[data-signing-field='true']",
    ),
  ].flatMap((field) => field.querySelector<HTMLElement>(TYPED_CONTROL) ?? []);
  const nearest = findNearestBox(
    controls.map((control) =>
      (
        control.closest("[data-signing-field='true']") ?? control
      ).getBoundingClientRect(),
    ),
    { x: event.clientX, y: event.clientY },
  );
  const control = nearest === null ? undefined : controls[nearest];

  if (control instanceof HTMLButtonElement) {
    control.click();
  } else {
    control?.focus();
  }
}
