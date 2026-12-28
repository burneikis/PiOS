import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { easing, moveMs } from "../motion.ts";

/**
 * Content that opens and closes by its height, so what is around it slides
 * rather than jumps.
 *
 * Closed content is not in the page. While it closes it stays as it last was:
 * a card that is answered or a tool that ends has new content by then, which
 * would show for a moment on the way out.
 */
export function Fold({ open, appear, gap, className, onClosed, children }: {
  open: boolean;
  /** Opens on being added too, rather than being there from the start. */
  appear?: boolean;
  /** The space its container keeps around it, closed along with it. */
  gap?: string;
  className?: string;
  onClosed?: () => void;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [present, setPresent] = useState(open);
  const shown = useRef(children);
  if (open) shown.current = children;
  if (open && !present) setPresent(true);

  const was = useRef(appear ? false : open);
  const running = useRef<Animation | null>(null);
  const closed = useRef(onClosed);
  closed.current = onClosed;

  useLayoutEffect(() => {
    if (was.current === open) return;
    was.current = open;
    const el = box.current;
    if (!el) return;
    const done = () => {
      running.current = null;
      el.style.overflow = "";
      if (open) return;
      setPresent(false);
      closed.current?.();
    };
    // Turned round half way, it goes back from where it had got to.
    const from = running.current ? el.offsetHeight : open ? 0 : el.offsetHeight;
    running.current?.cancel();
    const ms = moveMs();
    if (!ms) return done();
    const full = el.offsetHeight;
    const shut = { height: "0px", opacity: 0, marginTop: gap ? `calc(-1 * ${gap})` : "0px" };
    const whole = { height: `${full}px`, opacity: 1, marginTop: "0px" };
    const start = { ...(open ? shut : whole), height: `${from}px` };
    el.style.overflow = "hidden";
    const animation = el.animate([start, open ? whole : shut], {
      duration: ms,
      easing: easing(),
      // Held shut until it is out of the page, or it would show whole for a frame.
      fill: open ? "none" : "forwards",
    });
    running.current = animation;
    animation.onfinish = done;
  }, [open, gap]);

  if (!present) return null;
  return (
    <div ref={box} className={className ? `fold ${className}` : "fold"} inert={!open}>
      {shown.current}
    </div>
  );
}

export interface FoldItem {
  key: string;
  node: ReactNode;
}

/**
 * A stack whose items fold in as they come and out as they go.
 *
 * Always in the page, taking no room while empty, not even its container's
 * gap: the last item to leave would otherwise end with a jump of that much.
 */
export function FoldList({ items, className }: { items: FoldItem[]; className?: string }) {
  const [held, setHeld] = useState(items);
  const first = useRef(new Set(items.map((item) => item.key)));
  const open = new Set(items.map((item) => item.key));

  // What left keeps its place among the rest until it has folded away.
  const merged = [...items];
  held.forEach((item, index) => {
    if (open.has(item.key)) return;
    const before = held.slice(0, index).findLast((other) => merged.some((m) => m.key === other.key));
    merged.splice(before ? merged.findIndex((m) => m.key === before.key) + 1 : 0, 0, item);
  });
  if (merged.length !== held.length || merged.some((item, index) => item.key !== held[index]!.key)) setHeld(merged);

  return (
    <div className={className ? `folds ${className}` : "folds"}>
      {merged.map((item) => (
        <Fold
          key={item.key}
          open={open.has(item.key)}
          appear={!first.current.has(item.key)}
          onClosed={() => {
            first.current.delete(item.key);
            setHeld((current) => current.filter((other) => other.key !== item.key));
          }}
        >
          {item.node}
        </Fold>
      ))}
    </div>
  );
}

/**
 * Goes from one height to the next when `id` says the content is another.
 * Its own growth, as a field gaining a line, is not slowed down.
 */
export function Resize({ id, anchor = "top", children }: {
  id: string;
  /** The edge the content keeps to while the box is not yet its size. */
  anchor?: "top" | "bottom";
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const height = useRef(0);
  const last = useRef(id);
  const running = useRef<Animation | null>(null);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      height.current = el.offsetHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (last.current === id) return;
    last.current = id;
    const el = box.current;
    const from = height.current;
    if (!el || !from) return;
    running.current?.cancel();
    const to = el.offsetHeight;
    const ms = moveMs();
    if (!ms || from === to) return;
    el.style.overflow = "hidden";
    const animation = el.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: ms, easing: easing() });
    running.current = animation;
    animation.onfinish = () => {
      running.current = null;
      el.style.overflow = "";
    };
  }, [id]);

  return (
    <div ref={box} className={`resize ${anchor}`}>
      {children}
    </div>
  );
}
