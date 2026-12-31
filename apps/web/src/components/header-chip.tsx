import { useEffect, useRef, useState, type ReactNode } from "react";

/** How many of something run, in the chat header, and the list of them on a tap. */
export function HeaderChip({ count, noun, icon, label, title, children }: {
  count: number;
  noun: string;
  /** Stands in for the dot and the noun on a phone, where two chips would leave the title no room. */
  icon?: ReactNode;
  /** What one is called where the noun alone says too little. */
  label: string;
  title: string;
  children: ReactNode | ((close: () => void) => ReactNode);
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  const plural = count === 1 ? "" : "s";
  return (
    <div className="menu header-list" ref={root}>
      <button
        type="button"
        className="chip jobs-chip"
        aria-expanded={open}
        aria-label={`${count} ${label}${plural} running`}
        onClick={() => setOpen(!open)}
      >
        <span className={`job-dot${icon ? " wide-only" : ""}`} aria-hidden="true" />
        {icon ? <span className="narrow-only">{icon}</span> : null}
        <span>
          {count}
          <span className={icon ? "wide-only" : undefined}>{` ${noun}${plural}`}</span>
        </span>
      </button>
      {open ? (
        <div className="menu-popover jobs-popover">
          <div className="jobs-popover-head">{title}</div>
          {typeof children === "function" ? children(() => setOpen(false)) : children}
        </div>
      ) : null}
    </div>
  );
}
