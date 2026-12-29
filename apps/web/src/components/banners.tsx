import { readableError, type RetryStatus, type SessionSummary } from "@pios/protocol";
import type { SessionView, SupervisorState } from "@pios/client-core";
import { FoldList } from "./fold.tsx";

/**
 * Everything the user has to know that is not a message.
 *
 * Nothing here is swallowed: an extension that failed, a retry in progress, or
 * a compaction that is rewriting history all change what the agent will do
 * next, so they are surfaced even when they are noisy.
 */
export function Banners({ state, view, session, waiting, onTrust, onStop, onDismissNotice }: {
  state: SupervisorState;
  view: SessionView | null;
  session: SessionSummary | null;
  /** A question put off on this device, still waiting for an answer. */
  waiting?: { title: string; onAnswer: () => void };
  onTrust: () => void;
  /**
   * Gives up on whatever is in progress: a provider that keeps failing, or a
   * compaction. pi's abort cancels both.
   */
  onStop: () => void;
  /** Extension messages are the only banners a user can clear by hand. */
  onDismissNotice: (id: string) => void;
}) {
  const banners = [] as { key: string; tone: string; text: string; action?: () => void; actionLabel?: string }[];

  const settling = state.settling && (state.transport === "connecting" || state.transport === "waiting");
  if (state.transport !== "connected" && !settling) {
    banners.push({
      key: "transport",
      tone: state.transport === "blocked" ? "error" : "warn",
      text: transportText(state),
    });
  } else if (state.sync === "error") {
    // A healthy socket with stale data. Saying "disconnected" here would be a
    // lie and would send the user looking at their wifi.
    banners.push({ key: "sync", tone: "warn", text: "Connected, but out of sync." });
  }

  if (waiting) {
    // First: the agent is stopped on it, so it is the next thing to do here.
    banners.push({
      key: "waiting",
      tone: "warn",
      text: `Question waiting: ${waiting.title}`,
      actionLabel: "Answer",
      action: waiting.onAnswer,
    });
  }

  if (session && !session.trusted) {
    banners.push({
      key: "trust",
      tone: "warn",
      text: "Untrusted directory: project extensions and settings are not loaded.",
      actionLabel: "Trust this directory",
      action: onTrust,
    });
  }
  if (session?.status === "crashed") {
    banners.push({ key: "crashed", tone: "error", text: "The pi process crashed and was restarted." });
  }

  if (view?.status.compaction) {
    banners.push({
      key: "compaction",
      tone: "info",
      text: `Compacting context (${view.status.compaction.reason})…`,
      actionLabel: "Stop",
      action: onStop,
    });
  }
  if (view?.status.retry) {
    banners.push({
      key: "retry",
      tone: "warn",
      text: retryText("Retrying", view.status.retry),
      actionLabel: "Stop",
      action: onStop,
    });
  }
  if (view?.status.summarizationRetry) {
    banners.push({
      key: "summarization-retry",
      tone: "warn",
      text: retryText("Retrying summary", view.status.summarizationRetry),
      actionLabel: "Stop",
      action: onStop,
    });
  }
  for (const [index, failure] of (view?.status.extensionErrors ?? []).entries()) {
    banners.push({
      key: `ext-${index}`,
      tone: "error",
      text: `Extension error${failure.extensionPath ? ` in ${failure.extensionPath}` : ""}: ${failure.error}`,
    });
  }

  for (const notice of view?.notices ?? []) {
    banners.push({
      key: `notice-${notice.id}`,
      tone: notice.type === "error" ? "error" : notice.type === "warning" ? "warn" : "info",
      text: notice.message,
      actionLabel: "Dismiss",
      action: () => onDismissNotice(notice.id),
    });
  }

  return (
    <FoldList
      className="banners"
      items={banners.map((banner) => ({
        key: banner.key,
        node: (
          <div className={`banner ${banner.tone}`}>
            <span>{banner.text}</span>
            {banner.action ? (
              <button type="button" onClick={banner.action}>
                {banner.actionLabel}
              </button>
            ) : null}
          </div>
        ),
      }))}
    />
  );
}

function retryText(label: string, retry: RetryStatus): string {
  const attempt = `attempt ${retry.attempt}${retry.maxAttempts ? `/${retry.maxAttempts}` : ""}`;
  return `${label} (${attempt})${retry.error ? `: ${readableError(retry.error)}` : ""}`;
}

function transportText(state: SupervisorState): string {
  switch (state.transport) {
    case "offline":
      return "Offline. Showing cached transcript; prompts are queued.";
    case "connecting":
      return "Connecting…";
    case "waiting":
      // The relay is up but the machine behind it is not: asleep, rebooting,
      // or its daemon stopped. Nothing on the phone can fix that.
      if (state.blockedReason === "host offline") {
        return `Machine offline. Retrying (attempt ${state.attempts}); prompts are queued.`;
      }
      return `Reconnecting (attempt ${state.attempts})${state.blockedReason ? `: ${state.blockedReason}` : ""}`;
    case "blocked":
      return `Cannot connect: ${state.blockedReason ?? "check pairing"}`;
    default:
      return "Not connected.";
  }
}
