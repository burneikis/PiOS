import type {
  ArtifactRef,
  ExtensionUiRequest,
  ImageContent,
  ReplyTarget,
  SessionSummary,
  StreamingBehavior,
} from "@pios/protocol";
import { isDaemonReport, parseReply, questionsOf, stripAnsi, typedText } from "@pios/protocol";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, Fragment, type ReactNode } from "react";
import { useClient, useSessionView } from "../client-provider.tsx";
import { useEdgeSwipe } from "../edge-swipe.ts";
import { copyText } from "../clipboard.ts";
import { downloadFile, FileAccessContext } from "../files.ts";
import { collapseHome, compactCount, isolate, messageOf, sessionTitle } from "../format.ts";
import { useStickToBottom } from "../scroll.ts";
import { lastAssistantText, type SessionView, type SupervisorState, type ViewItem } from "@pios/client-core";
import { gapText } from "../pilot-mode.ts";
import { Banners } from "./banners.tsx";
import { Composer } from "./composer.tsx";
import { Fold, FoldList, Resize } from "./fold.tsx";
import type { NativeCommand } from "./native-commands.ts";
import { sessionState } from "../session-status.ts";
import { splitDialogs, useLaterDialogs } from "../later-dialogs.ts";
import { DialogSheet, type DialogAnswer } from "./dialog-sheet.tsx";
import { QuestionCard, questionsLeft } from "./question-card.tsx";
import { useQuestionDrafts } from "../question-drafts.ts";
import { Divider, Menu, type MenuItem } from "./ui.tsx";
import { GitChip, GitView } from "./git-view.tsx";
import { JobsChip } from "./job-cards.tsx";
import { ParentBanner, useParentLabel } from "./sub-session-cards.tsx";
import { useGitStatus } from "../git.ts";
import { FileView } from "./file-view.tsx";
import { newestShown, OpenArtifactContext } from "../artifacts.ts";
import { ArtifactView } from "./artifact-view.tsx";
import { recallOpenFile, rememberOpenFile } from "../file-edit.ts";
import {
  ArchiveIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  FileIcon,
  FolderIcon,
  PauseIcon,
  PencilIcon,
  PilotIcon,
  TerminalIcon,
  WarningIcon,
} from "./icons.tsx";
import type { SessionState } from "../session-status.ts";
import { BashCard, MessageBubble, spokenParts, StreamingBubble, StreamingReply, TypingBubble } from "./message.tsx";
import { ReplyQuote, type SteeringTurns } from "./replies.tsx";
import { useReplyDraft } from "../reply-draft.ts";
import { SessionInfo } from "./session-info.tsx";
import { PartImage } from "./image-view.tsx";
import { StatusLine } from "./status-line.tsx";
import type { Draft } from "../drafts.ts";

// xterm.js is most of a megabyte; a chat that never opens a shell skips it.
const TerminalView = lazy(() =>
  import("./terminal-view.tsx").then((module) => ({ default: module.TerminalView })),
);

/**
 * The session's state as a glyph, or nothing at all when it is idle.
 *
 * Idle is the default and restating it costs a quarter of the row; the states
 * that change what you do next are told apart by shape, since a single dot
 * cannot distinguish "waiting on you" from "broken". The word survives in the
 * session list and in the label here.
 */
function StatusMark({ state }: { state: SessionState }) {
  // Its place stays, or the title beside it would move with every turn.
  if (state.tone === "idle" || state.tone === "cold" || state.tone === "complete") {
    return <span className="status-mark" aria-hidden="true" />;
  }
  return (
    <span className={`status-mark ${state.tone}`} role="img" aria-label={state.label} title={state.label}>
      {state.tone === "running" ? <span className="spinner" /> : null}
      {state.tone === "waiting" ? <PauseIcon /> : null}
      {state.tone === "crashed" || state.tone === "untrusted" ? <WarningIcon /> : null}
    </span>
  );
}

/** Extension widgets for one slot. pi defaults an unplaced widget above. */
function widgets(view: SessionView | null, placement: "aboveEditor" | "belowEditor") {
  const items = (view?.presentation.widgets ?? []).filter(
    (widget) => (widget.placement ?? "aboveEditor") === placement,
  );
  if (items.length === 0) return null;
  return (
    <div className="ext-widgets">
      {items.map((widget) => (
        <div key={widget.key} className="ext-widget">
          {widget.lines.map((line, index) => (
            <div key={index} className="line">
              {line}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function ChatView({
  sessionId,
  session,
  draft,
  state,
  baseUrl,
  deviceToken,
  onTrust,
  onBack,
  nativeCommands,
  pilotTop,
  project,
  overPilot,
}: {
  sessionId: string;
  session: SessionSummary | null;
  /** Set while this is a composer with no session behind it yet. */
  draft: Draft | null;
  state: SupervisorState;
  /** Daemon HTTP origin, for files and uploads. */
  baseUrl: string | null;
  deviceToken: string;
  onTrust: () => void;
  onBack: () => void;
  /** Commands this client runs itself, offered beside pi's own. */
  nativeCommands: NativeCommand[];
  /**
   * Set when this is pilot's chat: what a phone shows in place of the title.
   * Pilot sits in no project, so the git, file and shell controls go with it.
   */
  pilotTop?: ReactNode;
  /** Set when this is a project's chat, which steers as pilot does, but in a folder of its own. */
  project?: { name: string; onArchive: () => void };
  /** Opened from pilot, so back leads to where it was opened, on a wide window too. */
  overPilot?: boolean;
}) {
  const client = useClient();
  const view = useSessionView(sessionId);
  const isPilot = pilotTop !== undefined;
  const steers = isPilot || project !== undefined;
  const pane = useRef<HTMLElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  const transcript = useStickToBottom(view, sessionId);
  // Stable, so a finished bubble is not redrawn for a closure it already had.
  const rewind = useCallback(
    (entryId: string) => client.rewind(sessionId, entryId),
    [client, sessionId],
  );
  const [replyingTo, setReplyingTo] = useReplyDraft(sessionId);
  // A message a quote leads to, while the pages up to it are fetched.
  const [seeking, setSeeking] = useState<string | null>(null);
  const agentName = isPilot ? "pilot" : project?.name;
  const chat = useMemo<SteeringTurns | undefined>(
    () =>
      agentName === undefined
        ? undefined
        : {
            agent: agentName,
            jump: setSeeking,
            reply: (target: ReplyTarget) => {
              setReplyingTo(target);
              dock.current?.querySelector<HTMLElement>("textarea, .vim-field .cm-content")?.focus();
            },
          },
    [agentName, setReplyingTo],
  );
  const { reveal } = transcript;
  const hasOlder = view?.hasOlder;
  const firstHeld = client.sessions.firstHeldIndex(sessionId);
  useEffect(() => {
    if (!seeking) return;
    const row = pane.current?.querySelector(`[data-entry="${CSS.escape(seeking)}"]`);
    // Loaded a page at a time, as a scroll up to it would.
    // The last page can be in the store a render before it is on screen, when
    // there is nothing left to ask for and still something to wait for.
    if (!row && hasOlder && (client.loadOlderEntries(sessionId) || !client.sessions.hasOlder(sessionId))) return;
    setSeeking(null);
    if (!row) return;
    reveal(row);
    row.classList.add("found");
    setTimeout(() => row.classList.remove("found"), 1600);
  }, [seeking, firstHeld, hasOlder, client, sessionId, reveal]);

  // Typing collapses the chrome around the field, so the keyboard leaves as
  // much transcript on screen as possible.
  const [composing, setComposing] = useState(false);
  // Same destination as the back button, for the gesture that replaces it.
  const edgeSwipe = useEdgeSwipe(onBack);

  // A draft has no session behind it yet, so everything a session would answer
  // for comes from the draft: its directory, and what it takes to start it.
  const create = useMemo(
    () =>
      draft
        ? {
            cwd: draft.cwd,
            trustProject: draft.trustProject,
            mode: draft.mode,
          }
        : undefined,
    [draft],
  );
  const cwd = session?.cwd ?? draft?.cwd;

  // A draft is addressed by its directory: the file routes have no session
  // to look it up by until the first prompt creates one.
  const draftCwd = draft?.cwd;
  const files = useMemo(
    () => ({ baseUrl, deviceToken, sessionId, cwd: draftCwd }),
    [baseUrl, deviceToken, sessionId, draftCwd],
  );
  // A sub-session's first prompt came from the session that started it.
  const parentLabel = useParentLabel(sessionId);
  const firstPromptKey = parentLabel && !view?.hasOlder
    ? view?.items.find((item) => item.kind === "message" && item.message.role === "user")?.key
    : undefined;
  const title = view?.presentation.title
    ? { text: view.presentation.title, path: false }
    : sessionTitle(session?.name, cwd);

  function send(text: string, images: ImageContent[], behavior?: StreamingBehavior) {
    client.prompt({
      sessionId,
      text,
      images,
      replyTo: (steers && replyingTo) || undefined,
      streamingBehavior: behavior,
      // The first prompt of a draft is what creates the session, so the
      // directory travels with it rather than ahead of it.
      create,
    });
    if (replyingTo) setReplyingTo(null);
  }

  // A branched session opens with the turn it was cut before already typed.
  // Claimed on mount, because the branch was created while another session
  // was on screen. Stamped, so the same text twice still reaches the composer.
  const [rewound, setRewound] = useState<{ text: string; at: number } | null>(null);
  useEffect(() => {
    const text = client.takeRewoundText(sessionId);
    setRewound(text === undefined ? null : { text, at: Date.now() });
  }, [client, sessionId]);

  // Queued messages taken back to edit land in the composer, ahead of
  // whatever is typed there already. Dropped once inserted: the composer
  // unmounts behind other screens, and would insert them again on return.
  const [dequeued, setDequeued] = useState<{ sessionId: string; text: string } | null>(null);
  const clearDequeued = useCallback(() => setDequeued(null), []);
  useEffect(
    () =>
      client.onDequeued((id, texts) => {
        if (id !== sessionId || !texts.length) return;
        setDequeued({ sessionId: id, text: texts.map(typedText).join("\n\n") });
        const reply = texts.map(parseReply).findLast((reply) => reply !== null);
        if (reply) setReplyingTo(reply.to);
      }),
    [client, sessionId, setReplyingTo],
  );

  // One at a time, oldest first: an extension chains its questions, and a
  // stack of sheets makes it unclear which one is being answered. A question
  // put off on this device waits behind a banner instead, with the composer
  // and the whole transcript back in view.
  const later = useLaterDialogs();
  // ask_user's questions are a card in the chat, not a sheet over the composer.
  const ask = view?.dialogs.find((d) => questionsOf(d));
  const askQuestions = ask ? questionsOf(ask) : null;
  const { open: dialog, waiting } = splitDialogs((view?.dialogs ?? []).filter((d) => !questionsOf(d)), later);
  const drafts = useQuestionDrafts();
  const card = useRef<HTMLElement | null>(null);
  const cardOff = useOffscreen(card, ask?.id);
  // A question one of this client's own commands asks, in the same sheet an
  // extension's question uses. The agent is not waiting on it.
  const [question, setQuestion] = useState<LocalQuestion | null>(null);
  const [showInfo, setShowInfo] = useState(false);
  useEffect(() => {
    setQuestion(null);
    setShowInfo(false);
  }, [sessionId]);

  const say = (message: string, type?: "info" | "warning" | "error") =>
    client.sessions.addNotice(sessionId, message, type);

  async function copyLastAnswer() {
    const text = view ? lastAssistantText(view) : undefined;
    if (!text) return say("There is no answer to copy yet.", "warning");
    if (await copyText(text)) say("Copied the last answer.");
    else say("This browser could not copy the last answer.", "warning");
  }

  function exportSession(path: string) {
    // RPC mode only exports HTML; a `.jsonl` name would hold HTML.
    if (/\.jsonl$/i.test(path)) return say("Only HTML exports are available here.", "warning");
    client.exportSession(sessionId, path);
  }

  // Only this device's own request is answered, so the file is fetched to the
  // device that asked for it. One outside the project is not served, and the
  // path on the machine is all there is to show.
  useEffect(
    () =>
      client.onExported((exportedFrom, path) => {
        if (exportedFrom !== sessionId) return;
        say(`Exported to ${collapseHome(path)}`);
        if (!cwd || !path.startsWith(`${cwd}/`)) return;
        downloadFile(files, path).catch((error: unknown) =>
          say(`The export could not be downloaded: ${messageOf(error)}`, "warning"),
        );
      }),
    [client, sessionId, cwd, files],
  );

  function rename(name: string) {
    if (name.trim()) client.setSessionName(sessionId, name.trim());
  }

  // The header's title edits in place: a click or tap on the name renames.
  const [naming, setNaming] = useState(false);
  useEffect(() => setNaming(false), [sessionId]);
  function finishNaming(input: HTMLInputElement, keep: boolean) {
    if (keep && input.value.trim() !== (session?.name ?? "")) rename(input.value);
    setNaming(false);
  }

  function setAutoCompaction(answer: string) {
    const enabled = /^(on|true|yes|enable)/i.test(answer);
    const disabled = /^(off|false|no|disable)/i.test(answer);
    if (enabled || disabled) client.setAutoCompaction(sessionId, enabled);
  }

  /**
   * pi's terminal commands about this session. Not for a draft: there is no
   * session to name or compact until the first prompt creates one.
   */
  const sessionCommands: NativeCommand[] = draft
    ? []
    : [
        {
          name: "name",
          description: "Name this session",
          run: (args) =>
            args
              ? rename(args)
              : setQuestion({
                  request: {
                    type: "extension_ui_request",
                    id: "pios-name",
                    method: "input",
                    title: "Name this session",
                    prefill: session?.name ?? "",
                  },
                  answer: (answer) => rename(answer.value ?? ""),
                }),
        },
        {
          name: "compact",
          description: "Summarise the history to free up context",
          run: (args) => client.compact(sessionId, args),
        },
        { name: "copy", description: "Copy the last answer", run: () => void copyLastAnswer() },
        {
          name: "terminal",
          description: "Open a shell in this directory",
          run: () => setSubview("terminal"),
        },
        {
          name: "session",
          description: "Session file, messages, tokens and cost",
          run: () => setShowInfo(true),
        },
        {
          name: "export",
          description: "Export the session as HTML",
          run: exportSession,
        },
        {
          name: "reload",
          description: "Reload extensions, skills, templates and context files",
          run: () => client.reload(sessionId),
        },
        {
          name: "autocompact",
          description: "Compact on its own near the context limit",
          run: (args) =>
            args
              ? setAutoCompaction(args)
              : setQuestion({
                  request: {
                    type: "extension_ui_request",
                    id: "pios-autocompact",
                    method: "select",
                    title:
                      session?.autoCompaction === undefined
                        ? "Auto-compaction"
                        : `Auto-compaction is ${session.autoCompaction ? "on" : "off"}`,
                    options: ["On", "Off"],
                  },
                  answer: (answer) => setAutoCompaction(answer.value ?? ""),
                }),
        },
      ];
  const rowState = sessionState(session ?? undefined, {
    running: view?.running,
    interrupting: view?.interrupting,
    // The local dialog leads the summary that announces it, and this client is
    // the one being asked.
    blocked: Boolean(dialog ?? waiting),
  });

  // Re-read when a turn settles, because that is when the agent has stopped
  // writing files. Held here rather than in the git view, so the header chip
  // and the view show the same read.
  const git = useGitStatus(isPilot ? null : files, view?.running ?? false);

  // The open file survives the app being backgrounded, so coming back lands
  // where the work was, and the header icon reopens it in one tap.
  const [openPath, setOpenPath] = useState<string | null>(() => recallOpenFile(sessionId));
  const [subview, setSubview] = useState<"files" | "git" | "terminal" | null>(null);
  // Over the chat, not in its place, so closing it is back at the card. Not
  // remembered: a page that hangs the app must not be what the app opens on.
  const [artifact, setArtifact] = useState<ArtifactRef | null>(null);
  const closeArtifact = useCallback(() => setArtifact(null), []);
  useEffect(() => {
    setOpenPath(recallOpenFile(sessionId));
    setSubview(null);
    setArtifact(null);
  }, [sessionId]);

  // The dock floats over the transcript, so the transcript has to reserve
  // exactly as much room as the dock currently takes. That reservation is
  // padding, so it changes scrollHeight without resizing the scroller: the
  // pane cannot observe it and has to be told.
  useEffect(() => {
    const box = dock.current;
    if (!box) return;
    const measure = new ResizeObserver(() => {
      pane.current?.style.setProperty("--dock-height", `${box.offsetHeight}px`);
      transcript.settle();
    });
    measure.observe(box);
    return () => measure.disconnect();
    // The dock remounts when a subview closes, and has to be measured again.
  }, [transcript.settle, subview]);

  const menuItems: MenuItem[] = [
    {
      label: "Files",
      // The file it reopens, so the tap is not a guess.
      detail: openPath ? isolate(openPath) : undefined,
      icon: <FileIcon />,
      onSelect: () => setSubview("files"),
    },
    ...(cwd
      ? [{ label: "Terminal", icon: <TerminalIcon />, onSelect: () => setSubview("terminal") }]
      : []),
  ];
  const projectItems: MenuItem[] = project
    ? [
        { label: "Rename", icon: <PencilIcon />, onSelect: () => setNaming(true) },
        { label: "Archive", detail: "its folder stays", icon: <ArchiveIcon />, onSelect: project.onArchive },
      ]
    : [];

  if (subview === "git" && baseUrl) {
    return <GitView git={git} onClose={() => setSubview(null)} />;
  }

  if (subview === "terminal" && cwd) {
    return (
      <Suspense fallback={<section className="subview" />}>
        {/* Keyed by session, so a draft keeps its shell once it becomes one. */}
        <TerminalView terminalId={sessionId} cwd={cwd} onClose={() => setSubview(null)} />
      </Suspense>
    );
  }

  if (subview === "files" && baseUrl && cwd) {
    return (
      <FileAccessContext.Provider value={files}>
        {/* The same object the context carries: a fresh one on every
            streaming re-render would remount the editor. */}
        <FileView
          access={files}
          cwd={cwd}
          path={openPath}
          onOpen={(path) => {
            setOpenPath(path);
            rememberOpenFile(sessionId, path);
          }}
          onClose={() => setSubview(null)}
        />
      </FileAccessContext.Provider>
    );
  }

  return (
    <FileAccessContext.Provider value={files}>
    <OpenArtifactContext.Provider value={setArtifact}>
    <section className={`chat${composing ? " composing" : ""}${overPilot && !project ? " over-tabs" : ""}`} ref={pane} {...(artifact ? {} : edgeSwipe)}>
      {artifact && baseUrl ? (
        <ArtifactView
          key={artifact.id}
          artifact={artifact}
          seen={newestShown(view?.tools.values() ?? [], artifact.id)}
          access={files}
          onClose={closeArtifact}
        />
      ) : null}
      <header className="chat-header">
        {isPilot ? (
          <>
            <div className="pilot-top">{pilotTop}</div>
            <div className="title pilot-title wide-only">
              <PilotIcon width={16} height={16} />
              pilot
              <span className="muted line">steers your sessions, never edits</span>
            </div>
          </>
        ) : (
          <button
            type="button"
            className={`${overPilot ? "over-pilot" : "back"} icon ghost`}
            onClick={onBack}
            aria-label={overPilot ? "back to pilot" : "back to sessions"}
          >
            <ChevronLeftIcon />
          </button>
        )}
        {/* A path falls back to the directory it names, and is cut at the
            front: the end of a path is what tells two of them apart. */}
        {isPilot ? null : naming ? (
          <input
            className="title title-input"
            aria-label="session name"
            defaultValue={session?.name ?? ""}
            placeholder={title.text}
            autoFocus
            onFocus={(event) => event.currentTarget.select()}
            onKeyDown={(event) => {
              if (event.key === "Enter") finishNaming(event.currentTarget, true);
              if (event.key === "Escape") finishNaming(event.currentTarget, false);
            }}
            onBlur={(event) => finishNaming(event.currentTarget, true)}
          />
        ) : draft ? (
          <span className={`title line${title.path ? " tail" : ""}`}>
            {title.path ? isolate(title.text) : title.text}
          </span>
        ) : (
          <button
            type="button"
            className={`title title-button line${title.path ? " tail" : ""}`}
            title="Rename"
            onClick={() => setNaming(true)}
          >
            {title.path ? isolate(title.text) : title.text}
          </button>
        )}
        <StatusMark state={rowState} />
        <JobsChip sessionId={sessionId} />
        {isPilot ? null : (
        <>
        <GitChip git={git} onOpen={() => setSubview("git")} />
        {/* Wide windows have room for both in the bar; a phone keeps them
            in the menu. */}
        <button
          type="button"
          className="icon ghost wide-only"
          aria-label="Files"
          title={openPath ? `Files: ${openPath}` : "Files"}
          onClick={() => setSubview("files")}
        >
          <FileIcon />
        </button>
        {cwd ? (
          <button
            type="button"
            className="icon ghost wide-only"
            aria-label="Terminal"
            title="Terminal"
            onClick={() => setSubview("terminal")}
          >
            <TerminalIcon />
          </button>
        ) : null}
        <span className="narrow-only">
          <Menu label="session menu" items={[...menuItems, ...projectItems]} disabled={composing} />
        </span>
        {projectItems.length ? (
          <span className="wide-only">
            <Menu label="project menu" items={projectItems} />
          </span>
        ) : null}
        </>
        )}
      </header>

      <div
        className="transcript scroll-y"
        ref={transcript.ref}
        onScroll={transcript.onScroll}
        onMouseDown={composing ? keepComposerFocus : undefined}
      >
        {/* The tail is loaded first, because a chat is read from the bottom;
            the rest is fetched only if someone goes looking for it. */}
        {view?.hasOlder ? (
          <button
            type="button"
            className="ghost older"
            // Stays on top while entries arrive under it, so it is the one
            // line that cannot hold the reader's place.
            data-no-anchor
            onClick={() => client.loadOlderEntries(sessionId)}
          >
            Load earlier messages
          </button>
        ) : null}
        <ParentBanner sessionId={sessionId} />
        {steers && view?.empty ? <SteeringIntro project={project?.name} /> : null}
        {view?.items.map((item, index) => {
          if (item.kind === "message") {
            const gap = steers ? gapText(stampOf(view.items[index - 1]), stampOf(item)) : null;
            const bubble = (
              <MessageBubble
                from={item.key === firstPromptKey ? parentLabel : undefined}
                key={item.key}
                message={item.message}
                failedAttempts={item.failedAttempts}
                tools={view.tools}
                cwd={session?.cwd}
                blocked={view.dialogs.length > 0}
                entryId={item.entryId}
                onRewind={steers ? undefined : rewind}
                chat={chat}
              />
            );
            if (!gap) return bubble;
            return (
              <Fragment key={item.key}>
                <Divider>{gap}</Divider>
                {bubble}
              </Fragment>
            );
          }
          if (item.kind === "compaction") {
            return (
              <Divider key={item.key}>
                {item.tokensBefore
                  ? `Context compacted from ${compactCount(item.tokensBefore)} tokens`
                  : "Context compacted"}
              </Divider>
            );
          }
          if (item.kind === "streaming") {
            if (chat) return spokenParts(item.partial).length ? <StreamingReply key={item.key} partial={item.partial} /> : null;
            return <StreamingBubble key={item.key} partial={item.partial} tools={view.tools} cwd={session?.cwd} blocked={view.dialogs.length > 0} />;
          }
          return (
            <div key={item.key} className={`bubble user pending ${item.entry.status}`}>
              {chat && item.entry.replyTo ? <ReplyQuote to={item.entry.replyTo} chat={chat} /> : null}
              {item.entry.images.map((image, index) => (
                <PartImage key={index} alt="attachment" image={image} />
              ))}
              {item.entry.text}
              <span className="muted pending-state">
                {item.entry.status === "failed" ? (item.entry.lastError ?? "failed") : "queued"}
              </span>
              {item.entry.status === "failed" ? (
                <span className="row">
                  <button type="button" onClick={() =>
                      // The usual refusal is a prompt sent mid-turn without
                      // a behaviour, so a retry while busy queues it.
                      client.outbox.requeue(item.entry.commandId, {
                        streamingBehavior: view?.running
                          ? (item.entry.streamingBehavior ?? "followUp")
                          : item.entry.streamingBehavior,
                      })
                    }
                  >
                    Retry
                  </button>
                  <button type="button" onClick={() => client.outbox.discard(item.entry.commandId)}>
                    Discard
                  </button>
                </span>
              ) : null}
            </div>
          );
        })}
        {chat && view?.running && !view.dialogs.length && !answering(view) ? <TypingBubble /> : null}
        {/* Held until pi's own entry for the run arrives, so the output does
            not blink out between the last delta and the transcript. */}
        {view?.bash ? (
          <BashCard
            command={view.bash.command}
            output={view.bash.output}
            exitCode={view.bash.result?.exitCode ?? undefined}
            cancelled={view.bash.result?.cancelled}
            excludeFromContext={view.bash.excludeFromContext}
            running={view.bash.running}
            onAbort={() => client.abortBash(sessionId)}
          />
        ) : null}
        <Fold key={`ask:${sessionId}`} open={Boolean(ask && askQuestions)} gap="var(--turn-gap)">
          {ask && askQuestions ? (
            <QuestionCard
              key={ask.id}
              ref={card}
              request={ask}
              questions={askQuestions}
              onAnswer={(value) => client.answerDialog(sessionId, ask.id, { value })}
              onDecline={() => client.answerDialog(sessionId, ask.id, { cancelled: true })}
            />
          ) : null}
        </Fold>
      </div>

      <div className="dock" ref={dock}>
      {/* Only while the reader is away from the tail: at the bottom it would
          be a button that does nothing. */}
      <button
        type="button"
        className={`over-dock scroll-bottom icon${transcript.atBottom || (ask && cardOff) ? " away" : ""}`}
        onMouseDown={(event) => event.preventDefault()}
        onClick={transcript.scrollToBottom}
        aria-label="scroll to latest"
      >
        <ChevronDownIcon />
      </button>
      {ask && askQuestions && cardOff ? (
        // The card scrolled away while reading back: one tap brings it back.
        <button
          type="button"
          className="over-dock questions-chip"
          onMouseDown={(event) => event.preventDefault()}
          // The card is the last thing in the chat, so the end of the chat shows it whole above the composer.
          onClick={transcript.scrollToBottom}
        >
          {chipText(questionsLeft(ask.id, askQuestions.length, drafts), askQuestions.length)}
        </button>
      ) : null}
      {view && view.presentation.status.length > 0 ? (
        <div className="ext-status row">
          {view.presentation.status.map((item) => (
            <span key={item.key} className="chip line">
              {item.text}
            </span>
          ))}
        </div>
      ) : null}
      {widgets(view, "aboveEditor")}

      {/* The daemon's own queue, distinct from the outbox: these were
          delivered and are waiting on the agent, not on the network. */}
      <FoldList key={`queue:${sessionId}`} items={view && (view.queue.steering.length > 0 || view.queue.followUp.length > 0) ? [{ key: "queue", node: (
        <div className="queue">
          <div className="queue-list">
            {view.queue.steering.map((text, index) => (
              <div key={`s${index}`} className="queued steer">
                steering: {typedText(text)}
              </div>
            ))}
            {view.queue.followUp.map((text, index) => (
              <div key={`f${index}`} className="queued follow">
                follow-up: {typedText(text)}
              </div>
            ))}
          </div>
          {/* Takes back every typed message at once, as pi's own dequeue
              does. Reports to the agent stay queued. */}
          {[...view.queue.steering, ...view.queue.followUp].every(isDaemonReport) ? null : (
            <button type="button" className="link" onClick={() => client.dequeue(sessionId)}>
              Edit
            </button>
          )}
        </div>
      ) }] : []} />

      {/* Above the composer, not above the transcript: status belongs where
          the eye already is, next to what you are about to type. */}
      <Banners
        key={`banners:${sessionId}`}
        state={state}
        view={view}
        session={session}
        waiting={waiting ? {
          title: stripAnsi(waiting.title ?? "The agent is asking"),
          onAnswer: () => later.bringBack(waiting.id),
        } : undefined}
        onTrust={onTrust}
        onStop={() => client.interrupt(sessionId)}
        onDismissNotice={(id) => client.sessions.dismissNotice(sessionId, id)}
      />

      {/* The dialog takes the composer's place: the agent is blocked on it, so
          typing a prompt is not the next action, and the transcript it is
          asking about stays visible. */}
      <Resize
        key={`input:${sessionId}`}
        anchor="bottom"
        id={dialog?.id ?? question?.request.id ?? (showInfo ? "info" : composing ? "composing" : "composer")}
      >
      {dialog ? (
        <DialogSheet
          key={dialog.id}
          request={dialog}
          onAnswer={(answer) => client.answerDialog(sessionId, dialog.id, answer)}
          onLater={() => later.putOff(dialog.id)}
        />
      ) : question ? (
        <DialogSheet
          key={question.request.id}
          request={question.request}
          onAnswer={(answer) => {
            setQuestion(null);
            if (!answer.cancelled) question.answer(answer);
          }}
        />
      ) : showInfo ? (
        <SessionInfo sessionId={sessionId} session={session} onClose={() => setShowInfo(false)} />
      ) : (
        <Composer
          sessionId={sessionId}
          create={create}
          model={session?.model}
          thinkingLevel={session?.thinkingLevel}
          thinkingLevels={session?.thinkingLevels}
          running={view?.running ?? false}
          interrupting={view?.interrupting ?? false}
          editorText={rewound?.text ?? view?.presentation.editorText}
          editorTextKey={rewound?.at}
          insertText={dequeued?.sessionId === sessionId ? dequeued : undefined}
          onInserted={clearDequeued}
          nativeCommands={[
            ...nativeCommands,
            ...(isPilot ? sessionCommands.filter((c) => !PROJECT_COMMANDS.has(c.name)) : sessionCommands),
          ]}
          recipient={isPilot ? "pilot" : project?.name}
          replyingTo={chat && replyingTo ? { to: replyingTo, chat, onCancel: () => setReplyingTo(null) } : undefined}
          onSend={send}
          onBash={
            steers
              ? undefined
              : (command, excludeFromContext) => client.runBash(sessionId, command, excludeFromContext)
          }
          onInterrupt={() => client.interrupt(sessionId)}
          onComposingChange={setComposing}
        />
      )}
      </Resize>
      {widgets(view, "belowEditor")}
      <StatusLine
        sessionId={sessionId}
        running={view?.running ?? false}
        draft={Boolean(draft)}
        baseUrl={baseUrl}
        token={deviceToken}
      />
      </div>
    </section>
    </OpenArtifactContext.Provider>
    </FileAccessContext.Provider>
  );
}

/** Commands about a session's project or its name, which pilot's chat has no say in. */
const PROJECT_COMMANDS = new Set(["name", "terminal"]);

/** Whether the agent's words are coming in, so nothing need stand in for them. */
function answering(view: SessionView): boolean {
  return view.items.some((item) => item.kind === "streaming" && spokenParts(item.partial).length > 0);
}

/** When a message was sent or said, for the pauses pilot's chat marks. */
function stampOf(item: ViewItem | undefined): number | undefined {
  if (item?.kind !== "message") return undefined;
  return "timestamp" in item.message ? (item.message.timestamp ?? undefined) : undefined;
}

/** An empty chat that steers says what it is for, in the things it answers. */
function SteeringIntro({ project }: { project?: string }) {
  if (project !== undefined) {
    return (
      <div className="pilot-intro">
        <FolderIcon width={26} height={26} />
        <p>{`This chat runs ${project}: it starts its tasks, works through its todos and tells you what came of them.`}</p>
        <ul className="muted">
          <li>“Start on todo 1 in a worktree.”</li>
          <li>“What’s left to do here?”</li>
        </ul>
      </div>
    );
  }
  return (
    <div className="pilot-intro">
      <PilotIcon width={26} height={26} />
      <p>Pilot starts sessions, watches them and tells you what came of them.</p>
      <ul className="muted">
        <li>“What’s waiting on me?”</li>
        <li>“Start a session in pios to fix the flaky test.”</li>
        <li>“Tell the api session to go with SQLite.”</li>
      </ul>
    </div>
  );
}

/**
 * Keeps the keyboard up when a control in the transcript is pressed. On iOS the
 * blur re-lays out the page between the press and the click, and WebKit then
 * delivers the click to the transcript instead: the first tap would only
 * dismiss the keyboard. A press on plain text still dismisses it.
 */
function keepComposerFocus(event: React.MouseEvent) {
  if (event.target instanceof Element && event.target.closest("button, a, summary, [role=button]")) {
    event.preventDefault();
  }
}

function chipText(left: number, count: number): string {
  if (count === 1) return "A question is waiting ↓";
  return left === 0 ? "Answers ready to send ↓" : `${left} of ${count} questions left ↓`;
}

/** Whether the element has scrolled out of the transcript, all but a sliver of it. */
function useOffscreen(target: React.RefObject<HTMLElement | null>, key: string | undefined): boolean {
  const [off, setOff] = useState(false);
  useEffect(() => {
    setOff(false);
    const el = target.current;
    const scroller = el?.closest(".transcript");
    if (!el || !scroller || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(
      ([entry]) => setOff(Boolean(entry) && entry!.intersectionRect.height < 72),
      { root: scroller, threshold: [0, 0.05, 0.1, 0.25, 0.5, 1] },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [target, key]);
  return off;
}

interface LocalQuestion {
  request: ExtensionUiRequest;
  answer: (answer: DialogAnswer) => void;
}
