import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { moveMs } from "./motion.ts";

/** Within this much of the bottom still counts as "reading the tail". */
const BOTTOM_SLACK = 48;

/** How long scroll events after a lift still count as the reader's fling. */
const FLING_MS = 1200;

/** Long enough for a smooth scroll to land; past it the tail is snapped to. */
const GLIDE_MS = 600;

/**
 * How long a lift waits before re-pinning. A tap's click is hit-tested after
 * the lift, and pinning first would slide another element under the finger.
 */
const LIFT_MS = 300;

/** A child marked with this is never used to hold the reader's place. */
const NO_ANCHOR = "data-no-anchor";

interface Anchor {
  node: Element;
  /** Its top edge, relative to the scroller's top edge. */
  offset: number;
}

/**
 * Keeps a scroller pinned to its last line until the reader scrolls away, and
 * never moves it again after that.
 *
 * Only the reader can unpin it. Content arrives in bursts while a session
 * opens, images decode late, iOS clamps and re-clamps the offset: each of
 * those fires scroll events that land away from the bottom, and reading them
 * as "the reader left" strands the view mid-transcript. So position is only
 * trusted while a finger, wheel or key is moving it.
 *
 * Unpinned, the line being read stays put when content above it changes:
 * older entries are prepended, an image decodes. Browsers with scroll
 * anchoring do this themselves, but WebKit has none, so it is done here for
 * all of them.
 *
 * The pane shrinks whenever the keyboard opens or the dock above it grows. A
 * scroller left at the same scrollTop pushes its tail down behind the dock, so
 * a pinned pane is re-pinned and an unpinned one is shifted by the same amount
 * the bottom edge moved: either way the line under the dock stays put.
 *
 * `scope` names what is being scrolled. A new one is a different transcript in
 * the same node, which starts at its tail whatever the last one was doing.
 *
 * The scroller is taken through a callback ref because it remounts whenever
 * the chat swaps in another view, and observers left on the old node would
 * watch nothing.
 */
export function useStickToBottom<T>(marker: T, scope: string) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const stuck = useRef(true);
  // A finger on the glass owns the scroll position: writing scrollTop under it
  // makes the page jump back, and on iOS it also kills the fling.
  const touching = useRef(false);
  // A finger down anywhere. As a chat opens the drawer over it is still sliding
  // away, and can be handed the touch of a drag that scrolls the transcript.
  const finger = useRef(false);
  // Until then, scroll events are the reader's fling or wheel.
  const userUntil = useRef(0);
  // The "scroll to latest" glide in flight. Restarting it on every streamed
  // delta would keep it at its slow start forever, so it runs once and the
  // tail is snapped to when it ends.
  const gliding = useRef(false);
  const glideTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const liftTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const height = useRef(0);
  /** The content's height when last pinned: while it is the same, layout has moved nothing. */
  const pinnedAt = useRef(0);
  const anchor = useRef<Anchor | null>(null);
  // Mirrors `stuck` for rendering only: the ref drives the pinning, which must
  // not wait for a render.
  const [atBottom, setAtBottom] = useState(true);

  const pin = useCallback(() => {
    if (!el || touching.current) return;
    height.current = el.clientHeight;
    if (gliding.current) return;
    // Over-scroll is clamped by the browser, so no scrollHeight math here.
    el.scrollTop = el.scrollHeight;
    pinnedAt.current = el.scrollHeight;
    setAtBottom(true);
  }, [el]);

  /** Remembers the first line on screen, to hold it there later. */
  const capture = useCallback(() => {
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    const children = el.children;
    // Children are stacked in order, so the first one still on screen is
    // found by bisection rather than by measuring hundreds of them.
    let low = 0;
    let high = children.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (children[mid]!.getBoundingClientRect().bottom > top) high = mid;
      else low = mid + 1;
    }
    for (let i = low; i < children.length; i++) {
      const node = children[i]!;
      if (node.hasAttribute(NO_ANCHOR)) continue;
      anchor.current = { node, offset: node.getBoundingClientRect().top - top };
      return;
    }
    anchor.current = null;
  }, [el]);

  /** Puts the remembered line back where it was, if something moved it. */
  const hold = useCallback(() => {
    if (!el) return;
    const held = anchor.current;
    if (held?.node.isConnected) {
      const drift = held.node.getBoundingClientRect().top - el.getBoundingClientRect().top - held.offset;
      if (Math.abs(drift) >= 1) el.scrollTop += drift;
    }
    // WebKit can leave the offset past the end when content below it shrinks,
    // and paints nothing there until the reader scrolls: a blank transcript.
    const end = el.scrollHeight - el.clientHeight;
    if (el.scrollTop > end) el.scrollTop = end;
  }, [el]);

  /** Whatever moved the content, the reader's view goes back to theirs. */
  const restore = useCallback(() => {
    if (stuck.current) pin();
    else if (!touching.current) {
      hold();
      capture();
    }
  }, [pin, hold, capture]);

  const onScroll = useCallback(() => {
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK;
    if (gliding.current) {
      // Mid-glide the position is ours, not the reader's.
      if (!near) return;
      // Landed. The tail may have grown while it flew, so it is snapped to.
      gliding.current = false;
      clearTimeout(glideTimer.current);
      pin();
      return;
    }
    if (
      !near && stuck.current && finger.current &&
      el.scrollHeight === pinnedAt.current && el.clientHeight === height.current
    ) {
      touching.current = true;
    }
    const byReader = touching.current || performance.now() < userUntil.current;
    if (byReader) {
      stuck.current = near;
      setAtBottom(near);
    } else if (stuck.current && !near) {
      // Layout moved the offset, not the reader: a pinned pane goes back.
      pin();
    } else if (!stuck.current && el.scrollHeight - el.scrollTop - el.clientHeight <= 1) {
      // The tail came up to the reader, as when content under them shrank:
      // they are reading it again.
      stuck.current = true;
      setAtBottom(true);
    }
    // Every move counts, a long fling outlasting the reader's window too: a
    // stale anchor would later yank the view back to where it used to be.
    if (!stuck.current) capture();
  }, [el, pin, capture]);

  /** Reader-driven glide back to the tail. */
  const scrollToBottom = useCallback(() => {
    if (!el) return;
    stuck.current = true;
    gliding.current = true;
    // The button has done its job the moment it is pressed.
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: moveMs() ? "smooth" : "auto" });
    clearTimeout(glideTimer.current);
    glideTimer.current = setTimeout(() => {
      if (!gliding.current) return;
      gliding.current = false;
      if (stuck.current) pin();
    }, GLIDE_MS);
  }, [el, pin]);

  /** Puts one of the transcript's lines mid-screen, and leaves the reader there. */
  const reveal = useCallback((node: Element) => {
    stuck.current = false;
    gliding.current = false;
    setAtBottom(false);
    node.scrollIntoView({ block: "center" });
    capture();
  }, [capture]);

  // Before the marker's effect, so the first content of a new transcript is
  // already pinned rather than held at the last one's place.
  useLayoutEffect(() => {
    stuck.current = true;
    gliding.current = false;
    anchor.current = null;
    clearTimeout(glideTimer.current);
    setAtBottom(true);
    pin();
  }, [scope, pin]);

  // Layout effect, not effect: the pin has to land in the same frame as the
  // new content, otherwise the transcript visibly jumps.
  useLayoutEffect(restore, [marker, restore]);

  useLayoutEffect(() => {
    if (!el) return;
    height.current = el.clientHeight;
    pin();

    const resize = new ResizeObserver(() => {
      const delta = height.current - el.clientHeight;
      height.current = el.clientHeight;
      if (stuck.current) pin();
      else if (touching.current) return;
      else if (delta !== 0) {
        el.scrollTop += delta;
        capture();
      } else restore();
    });
    resize.observe(el);
    // Content grows without a new render too: an image decodes, a card opens.
    const observeChildren = () => {
      for (const child of el.children) resize.observe(child);
    };
    observeChildren();
    const children = new MutationObserver(observeChildren);
    children.observe(el, { childList: true });

    const down = () => {
      finger.current = true;
    };
    const grab = () => {
      touching.current = true;
      gliding.current = false;
      clearTimeout(liftTimer.current);
    };
    const release = () => {
      finger.current = false;
      if (!touching.current) return;
      touching.current = false;
      userUntil.current = performance.now() + FLING_MS;
      // Momentum scroll events settle `stuck` from here; this covers a lift
      // with no fling, after content arrived under the finger.
      clearTimeout(liftTimer.current);
      liftTimer.current = setTimeout(() => {
        if (stuck.current) pin();
      }, LIFT_MS);
    };
    const steer = (event: Event) => {
      gliding.current = false;
      userUntil.current = performance.now() + FLING_MS;
      // Scrolling up leaves the tail at once, before the slack would.
      if (event instanceof WheelEvent && event.deltaY < 0) {
        stuck.current = false;
        setAtBottom(false);
      }
    };
    // A mouse drags the scrollbar with no wheel or touch event at all.
    const press = (event: PointerEvent) => {
      if (event.pointerType === "mouse") grab();
    };
    window.addEventListener("touchstart", down, { passive: true, capture: true });
    el.addEventListener("touchstart", grab, { passive: true });
    el.addEventListener("pointerdown", press);
    window.addEventListener("pointerup", release);
    el.addEventListener("wheel", steer, { passive: true });
    el.addEventListener("keydown", steer);
    // On the window: a touch keeps its first target, and a streamed bubble is
    // often replaced under the finger, so the lift never bubbles back here.
    window.addEventListener("touchend", release, { passive: true });
    window.addEventListener("touchcancel", release, { passive: true });
    return () => {
      clearTimeout(glideTimer.current);
      clearTimeout(liftTimer.current);
      resize.disconnect();
      children.disconnect();
      window.removeEventListener("touchstart", down, { capture: true });
      el.removeEventListener("touchstart", grab);
      el.removeEventListener("pointerdown", press);
      window.removeEventListener("pointerup", release);
      el.removeEventListener("wheel", steer);
      el.removeEventListener("keydown", steer);
      window.removeEventListener("touchend", release);
      window.removeEventListener("touchcancel", release);
    };
  }, [el, pin, capture, restore]);

  /** Re-pin after something outside the scroller changed its scrollHeight. */
  const settle = useCallback(() => {
    if (stuck.current) pin();
  }, [pin]);

  return { ref: setEl, onScroll, settle, atBottom, scrollToBottom, reveal };
}
