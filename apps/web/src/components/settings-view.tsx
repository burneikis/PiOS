import { useEffect, useState, type ReactNode } from "react";
import { httpBase, type Machine } from "../machine.ts";
import { disablePush, enablePush, pushState, type PushState } from "../push.ts";
import { desktopBridge } from "../desktop.ts";
import { FONT_SIZES, type Settings } from "../settings.ts";
import type { UsageReport } from "@pios/protocol";
import { fetchUsage, formatSpend, resetsIn } from "../usage.ts";
import { ModalCard, PickerHeader, SkeletonText } from "./ui.tsx";
import { ModeRow } from "./mode-row.tsx";
import { fetchDaemonSettings, modeBlurb, saveDaemonSettings } from "../session-modes.ts";
import type { SessionMode } from "@pios/protocol";
import { STATUS_LINE_ITEMS, STATUS_LINE_LABELS, type StatusLineItem } from "@pios/protocol";
import { saveStatusLineItems, useStatusLineItems } from "../status-line.ts";

/**
 * Every preference in one place, plus the machine itself.
 *
 * Preferences are defaults only: they decide how a session opens, and are
 * never pushed onto a transcript the reader has already adjusted by hand.
 */
export function SettingsView({ settings, machine, onChange, onForget, onClose }: {
  settings: Settings;
  machine: Machine;
  onChange: (settings: Settings) => void;
  onForget: () => void;
  onClose: () => void;
}) {
  const patch = (next: Partial<Settings>) => onChange({ ...settings, ...next });

  return (
    <ModalCard className="picker settings">
      <PickerHeader title="Settings" onCancel={onClose} />

      <div className="settings-group">
        <h3>New sessions</h3>
        <StartIn machine={machine} />
      </div>

      <div className="settings-group">
        <h3>Transcript</h3>
        <Toggle
          label="Show thinking by default"
          checked={settings.showThinking}
          onChange={(showThinking) => patch({ showThinking })}
        />
        <Toggle
          label="Expand tools by default"
          checked={settings.expandTools}
          onChange={(expandTools) => patch({ expandTools })}
        />
      </div>

      <div className="settings-group">
        <h3>Status line</h3>
        <StatusLineItems machine={machine} />
      </div>

      <div className="settings-group">
        <h3>Composer</h3>
        <Choice
          label="Mid-turn prompts"
          value={settings.steeringMode}
          options={[
            ["steer", "Steer"],
            ["followUp", "Follow-up"],
          ]}
          onChange={(steeringMode) => patch({ steeringMode })}
        />
      </div>

      <div className="settings-group">
        <h3>Directories</h3>
        <Choice
          label="Sort order"
          value={settings.directorySort}
          options={[
            ["recent", "Recent sessions first"],
            ["alphabetical", "Alphabetical"],
          ]}
          onChange={(directorySort) => patch({ directorySort })}
        />
      </div>

      <div className="settings-group">
        <h3>Files and terminal</h3>
        <Size
          label="Editor font size"
          value={settings.editorFontSize}
          onChange={(editorFontSize) => patch({ editorFontSize })}
        />
        <Size
          label="Terminal font size"
          value={settings.terminalFontSize}
          onChange={(terminalFontSize) => patch({ terminalFontSize })}
        />
      </div>

      <div className="settings-group">
        <h3>Claude usage</h3>
        <Usage machine={machine} />
      </div>

      <div className="settings-group">
        <h3>Notifications</h3>
        <Notifications machine={machine} />
      </div>

      <div className="settings-group">
        <h3>Machine</h3>
        <MachineRow machine={machine} onForget={onForget} />
      </div>
    </ModalCard>
  );
}

/**
 * Forgetting drops the device token, and getting it back means pairing again
 * at the machine, so it asks twice.
 */
function MachineRow({ machine, onForget }: { machine: Machine; onForget: () => void }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="settings-row stacked">
      <span className="settings-label">
        <span>{machine.label}</span>
        <span className="muted">{machine.url}</span>
      </span>
      <span className="row">
        {confirming ? (
          <>
            <button type="button" className="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </button>
            <button type="button" className="danger" onClick={() => onForget()}>
              Forget
            </button>
          </>
        ) : (
          <button type="button" className="ghost danger" onClick={() => setConfirming(true)}>
            Forget
          </button>
        )}
      </span>
    </div>
  );
}

/**
 * Push on `agent_settled`.
 *
 * Permission can only be asked for from a gesture, and on iOS only from an
 * installed web app, so every state the browser can be in is spelled out here
 * rather than hidden behind a toggle that silently does nothing.
 */
function Notifications({ machine }: { machine: Machine }) {
  const [state, setState] = useState<PushState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const base = httpBase(machine);

  useEffect(() => {
    let live = true;
    void pushState().then((next) => live && setState(next));
    return () => {
      live = false;
    };
  }, []);

  // Web Push has no push service inside the desktop app; it notifies itself.
  if (desktopBridge()) {
    return (
      <p className="muted">
        The desktop app notifies you when a session finishes or asks, while it is open.
      </p>
    );
  }
  if (state === "needs-install") {
    return <p className="muted">Add PiOS to the home screen to enable notifications.</p>;
  }
  if (state === "unsupported") return <p className="muted">This browser has no Web Push.</p>;
  if (state === "denied") {
    return <p className="muted">Notifications are blocked in the browser settings.</p>;
  }

  const toggle = (wanted: boolean) => {
    if (!base) return setError("This machine has no valid address.");
    setBusy(true);
    setError(null);
    void (wanted
      ? enablePush(base, machine.deviceToken)
      : disablePush(base, machine.deviceToken)
    )
      .then(setState)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "failed"))
      .finally(() => setBusy(false));
  };

  return (
    <>
      <Toggle
        label="Notify when an agent settles"
        hint="One notification per turn, skipped while you are watching."
        checked={state === "on"}
        // Laid out while the browser answers, so the row does not appear
        // under the reader a moment later.
        disabled={state === null}
        onChange={busy ? () => {} : toggle}
      />
      {error ? <p className="muted">{error}</p> : null}
    </>
  );
}

/**
 * What the line under the composer shows, for every device on this machine.
 * One switch per part, in the order the line draws them.
 */
function StatusLineItems({ machine }: { machine: Machine }) {
  const base = httpBase(machine);
  const items = useStatusLineItems(base, machine.deviceToken);
  const [error, setError] = useState<string | null>(null);

  function toggle(item: StatusLineItem, on: boolean) {
    if (!base) return;
    const next = on ? [...items, item] : items.filter((i) => i !== item);
    setError(null);
    saveStatusLineItems(base, machine.deviceToken, next).catch(() => setError("Could not save. Try again."));
  }

  return (
    <>
      {STATUS_LINE_ITEMS.map((item) => (
        <Toggle
          key={item}
          label={STATUS_LINE_LABELS[item]}
          checked={items.includes(item)}
          disabled={!base}
          onChange={(on) => toggle(item, on)}
        />
      ))}
      {error ? <p className="error">{error}</p> : null}
    </>
  );
}

/**
 * How new sessions start, kept on the machine so every device paired with it
 * starts the same way. Saved as soon as it is picked; the new-session picker
 * still overrides either for one session.
 */
function StartIn({ machine }: { machine: Machine }) {
  const [mode, setMode] = useState<SessionMode | null>(null);
  const [trust, setTrust] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const base = httpBase(machine);

  useEffect(() => {
    if (!base) return;
    let live = true;
    fetchDaemonSettings(base, machine.deviceToken)
      .then((settings) => {
        if (!live) return;
        setMode(settings.defaultMode);
        // Absent from a daemon older than the setting: untrusted, as it starts.
        setTrust(settings.trustNewSessions ?? false);
      })
      .catch(() => live && setError("Could not reach the machine."));
    return () => {
      live = false;
    };
  }, [base, machine.deviceToken]);

  if (error && !mode) return <p className="muted">{error}</p>;
  // The rows they will become, with nothing picked yet, so nothing moves when
  // the machine answers.
  if (!mode || !base) {
    return (
      <>
        <div className="settings-row stacked">
          <span className="settings-label">Start in</span>
          <ModeRow label="Start new sessions in" value={null} onChange={() => {}} disabled />
        </div>
        <p className="muted mode-blurb">
          <SkeletonText width="80%" />
        </p>
        <Toggle label={TRUST_LABEL} hint={TRUST_HINT} checked={false} disabled onChange={() => {}} />
      </>
    );
  }

  const pick = (next: SessionMode) => {
    const before = mode;
    setMode(next);
    setError(null);
    saveDaemonSettings(base, machine.deviceToken, { defaultMode: next })
      .then((settings) => setMode(settings.defaultMode))
      .catch(() => {
        setMode(before);
        setError("Could not save. The machine kept the old mode.");
      });
  };

  const pickTrust = (next: boolean) => {
    const before = trust;
    setTrust(next);
    setError(null);
    saveDaemonSettings(base, machine.deviceToken, { trustNewSessions: next })
      .then((settings) => setTrust(settings.trustNewSessions ?? next))
      .catch(() => {
        setTrust(before);
        setError("Could not save. The machine kept the old setting.");
      });
  };

  return (
    <>
      <div className="settings-row stacked">
        <span className="settings-label">Start in</span>
        <ModeRow label="Start new sessions in" value={mode} onChange={pick} />
      </div>
      <p className="muted mode-blurb">
        {modeBlurb(mode)}
      </p>
      <Toggle
        label={TRUST_LABEL}
        hint={TRUST_HINT}
        checked={trust ?? false}
        disabled={trust === null}
        onChange={pickTrust}
      />
      {error ? <p className="muted">{error}</p> : null}
    </>
  );
}

const TRUST_LABEL = "Trust new sessions";
const TRUST_HINT = "Trusted projects load their own extensions, settings and packages. Each new session can still change it.";

/**
 * Plan limits for the account the machine runs pi under.
 *
 * Read-only and best-effort: the daemon shells out to a CLI that may not be
 * installed, so "unavailable" is a normal answer and never an error.
 */
function Usage({ machine }: { machine: Machine }) {
  const [report, setReport] = useState<UsageReport | null | "loading" | "error">("loading");
  const base = httpBase(machine);

  useEffect(() => {
    if (!base) return;
    let live = true;
    void fetchUsage(base, machine.deviceToken)
      .then((next) => live && setReport(next))
      .catch(() => live && setReport("error"));
    return () => {
      live = false;
    };
  }, [base, machine.deviceToken]);

  if (report === "loading") return <UsageRows windows={null} />;
  if (report === "error") return <p className="muted">Could not reach the machine.</p>;
  if (!report) return <p className="muted">No usage data on this machine.</p>;

  return (
    <>
      <UsageRows windows={report.windows} />
      {report.spend ? <p className="muted">Extra usage: {formatSpend(report.spend)}</p> : null}
    </>
  );
}

/**
 * The usage windows, or while the machine is asked, the usual two in their
 * final shape, so the section keeps its height when the numbers arrive.
 */
function UsageRows({ windows }: { windows: UsageReport["windows"] | null }) {
  if (!windows) {
    return (
      <>
        {[0, 1].map((index) => (
          <div key={index} className="usage-row" aria-hidden="true">
            <span className="settings-label">
              <span>
                <SkeletonText width="8em" />
              </span>
              <span className="muted">
                <SkeletonText width="12em" />
              </span>
            </span>
            <span className="usage-bar" />
          </div>
        ))}
      </>
    );
  }
  return (
    <>
      {windows.map((window) => {
        const reset = window.resetsAt ? resetsIn(window.resetsAt) : null;
        return (
          <div key={window.key} className="usage-row">
            <span className="settings-label">
              <span>{window.label}</span>
              <span className="muted">
                {window.percent}% used{reset ? ` \u00b7 ${reset}` : ""}
              </span>
            </span>
            <span className="usage-bar">
              <span className="usage-fill" style={{ width: `${window.percent}%` }} />
            </span>
          </div>
        );
      })}
    </>
  );
}

function Row({ label, hint, control }: { label: string; hint?: string; control: ReactNode }) {
  return (
    <label className="settings-row">
      <span className="settings-label">
        <span>{label}</span>
        {hint ? <span className="muted">{hint}</span> : null}
      </span>
      {control}
    </label>
  );
}

function Toggle({ label, hint, checked, disabled, onChange }: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Row
      label={label}
      hint={hint}
      control={
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />
      }
    />
  );
}

function Choice<T extends string>({ label, hint, value, options, onChange }: {
  label: string;
  hint?: string;
  value: T;
  options: [T, string][];
  onChange: (value: T) => void;
}) {
  return (
    <Row
      label={label}
      hint={hint}
      control={
        <select value={value} onChange={(event) => onChange(event.target.value as T)}>
          {options.map(([option, text]) => (
            <option key={option} value={option}>
              {text}
            </option>
          ))}
        </select>
      }
    />
  );
}

function Size({ label, value, onChange }: {
  label: string;
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <Choice
      label={label}
      value={String(value)}
      options={FONT_SIZES.map((size) => [String(size), `${size} px`])}
      onChange={(next) => onChange(Number(next))}
    />
  );
}
