import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * How long something takes to move or change size, in ms.
 *
 * Read from the stylesheet, which owns the values and sets this one to zero
 * under Reduce Motion, so script and CSS cannot disagree.
 */
export function moveMs(): number {
  return parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--t-move")) || 0;
}

/** The app's one curve, for animations started from script. */
export function easing(): string {
  return getComputedStyle(document.documentElement).getPropertyValue("--ease").trim() || "ease";
}

/**
 * Rows of a list slide to their new places when their order changes.
 *
 * `order` names the rows from top to bottom. Without a change to it nothing
 * slides, so a row that only grew does not set the ones under it moving twice.
 */
export function useReorder(list: RefObject<HTMLElement | null>, order: string) {
  const tops = useRef(new WeakMap<Element, number>());
  const last = useRef(order);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const changed = last.current !== order;
    last.current = order;
    const ms = changed ? moveMs() : 0;
    const rows = [...el.children] as HTMLElement[];
    const next = rows.map((row) => row.offsetTop);
    rows.forEach((row, index) => {
      const from = tops.current.get(row);
      tops.current.set(row, next[index]!);
      const by = from === undefined ? 0 : from - next[index]!;
      // Further than a screen is a new list, not a row that moved.
      if (!ms || !by || Math.abs(by) > el.clientHeight) return;
      row.animate([{ transform: `translateY(${by}px)` }, { transform: "none" }], { duration: ms, easing: easing() });
    });
  });
}
