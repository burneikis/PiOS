import { useMemo, useRef, type TouchEvent } from "react";
import { EDGE_PX } from "./edge-swipe.ts";
import { haptic } from "./long-press.ts";

/** How far a message is dragged before letting go replies to it. */
const FIRE_PX = 56;
const MAX_PX = 76;
/** Sideways by this much before the message moves at all. */
const START_PX = 10;

/**
 * Handlers for dragging a message to the right to reply to it, as phones'
 * own messengers do. The message is moved by hand, not by a render: this runs
 * on every frame of the drag.
 */
export function useSwipeReply(onFire: (() => void) | undefined) {
  const fire = useRef(onFire);
  fire.current = onFire;
  const enabled = onFire !== undefined;
  return useMemo(() => {
    if (!enabled) return {};
    let drag: { x: number; y: number; row: HTMLElement; moving: boolean; armed: boolean } | null = null;
    const end = (replies: boolean) => {
      const ended = drag;
      drag = null;
      if (!ended?.moving) return;
      ended.row.classList.remove("swiping", "armed");
      ended.row.style.removeProperty("--swipe");
      if (replies && ended.armed) fire.current?.();
    };
    return {
      onTouchStart(event: TouchEvent<HTMLElement>) {
        const touch = event.touches[0];
        end(false);
        // The screen's edge brings the list in, and code and tables scroll sideways themselves.
        if (event.touches.length !== 1 || !touch || touch.clientX <= EDGE_PX) return;
        if (scrollsSideways(event.target as Element, event.currentTarget)) return;
        drag = { x: touch.clientX, y: touch.clientY, row: event.currentTarget, moving: false, armed: false };
      },
      onTouchMove(event: TouchEvent<HTMLElement>) {
        const touch = event.touches[0];
        if (!drag || !touch) return;
        if (event.touches.length !== 1) return end(false);
        const dx = touch.clientX - drag.x;
        if (!drag.moving) {
          if (Math.abs(touch.clientY - drag.y) > START_PX || dx < -START_PX) drag = null;
          if (!drag || dx < START_PX) return;
          drag.moving = true;
          drag.row.classList.add("swiping");
        }
        drag.row.style.setProperty("--swipe", `${Math.min(Math.max(dx - START_PX, 0), MAX_PX)}px`);
        const armed = dx - START_PX >= FIRE_PX;
        if (armed && !drag.armed) haptic();
        drag.armed = armed;
        drag.row.classList.toggle("armed", armed);
      },
      onTouchEnd: () => end(true),
      onTouchCancel: () => end(false),
    };
  }, [enabled]);
}

function scrollsSideways(target: Element, within: Element): boolean {
  for (let el: Element | null = target; el && el !== within; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}
