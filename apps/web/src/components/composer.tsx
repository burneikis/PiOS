import type { ImageContent, ModelOption, ReplyTarget, StreamingBehavior } from "@pios/protocol";
import type { SessionCreate } from "@pios/client-core";
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { useClient } from "../client-provider.tsx";
import { COMPOSER_TEXT_PREFIX } from "../drafts.ts";
import { uploadFile, useFileAccess } from "../files.ts";
import { isolate, messageOf } from "../format.ts";
import { isComputer, useSettings } from "../settings.ts";
import { browserStorage } from "../storage.ts";
import { CommandMenu, slashQuery, useSlashCommands, type MenuEntry } from "./command-menu.tsx";
import { applyMention, mentionAt, useFileMatches, type Mention } from "./file-mentions.ts";
import { PlusIcon, SendIcon, StopIcon } from "./icons.tsx";
import { nativeCommandFor, openSelect, type NativeCommand } from "./native-commands.ts";
import { ModelDialog } from "./model-dialog.tsx";
import { ModelPicker } from "./model-picker.tsx";
import { ReplyBar, type SteeringTurns } from "./replies.tsx";
import { ThinkingPicker } from "./thinking-picker.tsx";
import type VimFieldComponent from "./vim-field.tsx";

/** A non-image file, copied into the project as soon as it is picked. */
interface FileAttachment {
  id: number;
  name: string;
  /** Set once the daemon has it. */
  path?: string;
  error?: string;
}

let nextAttachmentId = 0;

/** What the composer asks of the field, whichever one it is. */
export interface MessageField {
  focus(): void;
  setCaret(at: number): void;
  /** Whether the text takes more than one line. */
  wraps(): boolean;
  /** In vim's normal mode with no command begun, so Enter and Escape are free. */
  idle?(): boolean;
}

/**
 * The field with vim keys, once it is wanted and has arrived. Null until then:
 * the textarea stands in, so there is always something to type in.
 */
function useVimField(): typeof VimFieldComponent | null {
  const wanted = useSettings().vimKeys && isComputer();
  const [loaded, setLoaded] = useState<typeof VimFieldComponent | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void import("./vim-field.tsx").then((module) => live && setLoaded(() => module.default));
    return () => {
      live = false;
    };
  }, [wanted]);
  return wanted ? loaded : null;
}

/**
 * Composes a prompt and hands it to the outbox.
 *
 * The draft is saved per session on every keystroke, because the tab can be
 * evicted at any moment on a phone, and never touches the socket: sending
 * means queueing.
 */
export function Composer({
  sessionId,
  create,
  model,
  thinkingLevel,
  thinkingLevels,
  running,
  interrupting,
  editorText,
  editorTextKey,
  insertText,
  onInserted,
  nativeCommands = [],
  recipient = "pi",
  replyingTo,
  onSend,
  onBash,
  onInterrupt,
  onComposingChange,
}: {
  sessionId: string;
  /** Set while this is a draft: what it takes to start the session behind it. */
  create?: SessionCreate;
  /** An extension asked to replace what is typed, e.g. a prompt template. */
  editorText?: string;
  /** Changes when the same text is handed over again, e.g. a second rewind. */
  editorTextKey?: number;
  /** Text put in front of what is typed, e.g. queued messages taken back. */
  insertText?: { text: string };
  /** `insertText` is in the box; the owner lets go of it. */
  onInserted?: () => void;
  /** Active model, for the picker's label. */
  model?: ModelOption;
  thinkingLevel?: string;
  /** Levels the active model accepts; empty hides the picker. */
  thinkingLevels?: string[];
  running: boolean;
  /** Stop was sent and the agent has not stopped yet. */
  interrupting: boolean;
  /** App-level commands, e.g. `/new`. The dock's own are added here. */
  nativeCommands?: NativeCommand[];
  /** Who the empty field says it writes to. */
  recipient?: string;
  /** The message this one answers, in a chat that steers. */
  replyingTo?: { to: ReplyTarget; chat: SteeringTurns; onCancel: () => void };
  onSend: (text: string, images: ImageContent[], behavior?: StreamingBehavior) => void;
  /** A `!` line: one shell command in the session cwd, not a prompt. */
  onBash?: (command: string, excludeFromContext: boolean) => void;
  onInterrupt: () => void;
  /** Focus of the field, so the pane can give the keyboard more room. */
  onComposingChange?: (composing: boolean) => void;
}) {
  const client = useClient();
  const steeringMode = useSettings().steeringMode;
  const [text, setText] = useState("");
  const [images, setImages] = useState<ImageContent[]>([]);
  const [files, setFiles] = useState<FileAttachment[]>([]);
  const access = useFileAccess();
  const [active, setActive] = useState(0);
  const area = useRef<HTMLTextAreaElement>(null);
  const field = useRef<MessageField>(null);
  const VimField = useVimField();
  /** Vim's mode, when it is one that does not type. */
  const [mode, setMode] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  // Length at which the text wrapped beside the send button.
  const [wrapAt, setWrapAt] = useState<number | null>(null);
  const thinkingSelect = useRef<HTMLSelectElement>(null);
  const [modelDialog, setModelDialog] = useState(false);
  // Tracked separately from the text: the same text has a different `@` token
  // under it depending on where the caret is.
  const [mention, setMention] = useState<Mention | null>(null);

  // The dock's own controls, named as pi names them, so `/model` does here
  // what it does in the terminal instead of reaching the model as text.
  // `/model` is the whole catalogue, which needs a search field, so it opens
  // a dialog rather than the dock's scoped select.
  const dockCommands: NativeCommand[] = [
    { name: "model", description: "Switch models", run: () => setModelDialog(true) },
  ];
  if (thinkingLevels && thinkingLevels.length > 1) {
    dockCommands.push({
      name: "thinking",
      description: "Set the thinking level",
      // A level it does not offer opens the picker: that is the list of the
      // ones it does.
      run: (args) => {
        const level = args.toLowerCase();
        if (thinkingLevels.includes(level)) client.setThinkingLevel(sessionId, level);
        else openSelect(thinkingSelect.current);
      },
    });
  }

  // A pi command is an ordinary prompt; the menu only helps write one. A
  // native command never becomes text at all.
  const localCommands = [...nativeCommands, ...dockCommands];
  const query = slashQuery(text);
  const commandMatches = useSlashCommands(sessionId, query, localCommands);
  // A chat with no project, as pilot's is, has no files to name.
  const fileMatches = useFileMatches(onBash ? mention : null);
  // A line can only be completing one thing at a time, and a slash command is
  // always at the very start, so it wins when both somehow match.
  // Nothing is being completed while vim takes the keys for commands.
  const matches: MenuEntry[] = mode
    ? []
    : commandMatches.length > 0
      ? commandMatches
      : fileMatches.map((path) => ({ name: path, label: path, badge: "file" }));
  // The list shrinks under the cursor when pi's answer arrives, so the
  // highlight is clamped where it is read rather than where it is set.
  const highlighted = Math.min(active, Math.max(matches.length - 1, 0));

  // One line until there is more to show: a tall empty box eats transcript on
  // a phone. The height has to be reset before it is read, or it only grows.
  // Remeasured on every layout change too, since the width changes with it.
  // The full width layout holds until the text is shorter than when it first
  // wrapped: measured there, the same text fits on one line, and the two
  // layouts would flip on every key.
  useLayoutEffect(() => {
    const box = area.current;
    if (box) {
      field.current = {
        focus: () => box.focus(),
        setCaret: (at) => box.setSelectionRange(at, at),
        wraps: () => {
          box.style.height = "auto";
          const wraps = box.scrollHeight > box.clientHeight + 1;
          box.style.height = `${box.scrollHeight}px`;
          return wraps;
        },
      };
    }
    const wraps = field.current?.wraps() ?? false;
    setWrapAt((at) => (at !== null && text.length >= at ? at : wraps ? text.length : null));
  }, [text, wrapAt, focused, VimField]);

  useEffect(() => {
    setText(browserStorage.get(COMPOSER_TEXT_PREFIX + sessionId) ?? "");
    setImages([]);
    setFiles([]);
  }, [sessionId]);

  // Keyed on the value, not on arrival: the daemon resends the same text on
  // every reconnect, and reapplying it would wipe what was typed since.
  useEffect(() => {
    if (editorText === undefined) return;
    setText(editorText);
    browserStorage.set(COMPOSER_TEXT_PREFIX + sessionId, editorText);
  }, [editorText, editorTextKey, sessionId]);

  useEffect(() => {
    if (!insertText) return;
    setText((typed) => {
      const next = typed.trim() ? `${insertText.text}\n\n${typed}` : insertText.text;
      browserStorage.set(COMPOSER_TEXT_PREFIX + sessionId, next);
      return next;
    });
    onInserted?.();
  }, [insertText, onInserted, sessionId]);

  function edit(value: string, caret?: number) {
    setText(value);
    setActive(0);
    setMention(caret === undefined ? null : mentionAt(value, caret));
    const key = COMPOSER_TEXT_PREFIX + sessionId;
    if (value) browserStorage.set(key, value);
    else browserStorage.remove(key);
  }

  // With the completed text, not a frame later: a letter typed in between would
  // have the caret put back before it.
  const completed = useRef<{ text: string; caret: number } | null>(null);
  useLayoutEffect(() => {
    if (completed.current?.text === text) field.current?.setCaret(completed.current.caret);
    completed.current = null;
  }, [text]);

  /** Runs a native command, or completes a pi one: most take arguments. */
  function choose(entry: MenuEntry) {
    if (entry.badge === "file") {
      if (!mention) return;
      const next = applyMention(text, mention, entry.name);
      completed.current = { text: next, caret: mention.start + entry.name.length + 2 };
      edit(next);
      field.current?.focus();
      return;
    }
    if (!entry.run) {
      edit(`/${entry.name} `);
      field.current?.focus();
      return;
    }
    edit("");
    entry.run("");
  }

  const uploaded = files.flatMap((file) => (file.path ? [file.path] : []));
  const uploading = files.some((file) => !file.path && !file.error);
  const sendable = !uploading && (text.trim() !== "" || images.length > 0 || uploaded.length > 0);

  function send() {
    const trimmed = text.trim();
    if (!sendable) return;
    // `/settings` is an app screen, not something the model should be told
    // about, however the line was finished.
    const native = nativeCommandFor(trimmed, localCommands);
    if (native) {
      edit("");
      native.command.run(native.args);
      return;
    }
    // pi's own shell prefixes: `!` runs a command and keeps the output in the
    // conversation, `!!` runs it for the reader alone. Images are ignored
    // rather than silently dropped into a shell that has no use for them.
    const bash = onBash ? bashCommand(trimmed) : null;
    if (bash && onBash) {
      onBash(bash.command, bash.excludeFromContext);
      edit("");
      return;
    }
    // Mandatory while the agent streams, ignored otherwise; sending it always
    // is simpler than tracking who won the race with `agent_settled`.
    // The model only sees text and images, so a file is handed over as a
    // path it can read with its own tools.
    const listed = uploaded.map((path) => `- ${path}`).join("\n");
    const message = listed ? `${trimmed}${trimmed ? "\n\n" : ""}Attached files:\n${listed}` : trimmed;
    onSend(message, images, running ? steeringMode : undefined);
    edit("");
    setImages([]);
    setFiles([]);
  }

  async function attach(picked: Iterable<File> | null) {
    for (const file of Array.from(picked ?? [])) {
      // An image the model can look at directly; one it cannot decode here
      // still reaches it as a file.
      const image = file.type.startsWith("image/") ? await readImage(file) : null;
      if (image) setImages((current) => [...current, image]);
      else upload(file);
    }
  }

  function upload(file: File) {
    const id = nextAttachmentId++;
    const update = (patch: Partial<FileAttachment>) =>
      setFiles((current) => current.map((f) => (f.id === id ? { ...f, ...patch } : f)));
    setFiles((current) => [...current, { id, name: file.name }]);
    if (!access?.baseUrl) return update({ error: "not connected" });
    uploadFile(access, file)
      .then((done) => update({ path: done.path }))
      .catch((cause: unknown) => update({ error: messageOf(cause) }));
  }

  function composing(on: boolean) {
    setFocused(on);
    onComposingChange?.(on);
  }

  // A screenshot is the fastest way to show the agent something, and on a
  // phone the clipboard is often the only path to one.
  function onPaste(e: ClipboardEvent) {
    const pasted = Array.from(e.clipboardData.files);
    if (pasted.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    void attach(pasted);
  }

  function onKey(e: KeyboardEvent) {
    // Checked before the menu: an explicit send is never a completion.
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      send();
      return;
    }
    if (matches.length > 0) {
      // Dismiss without losing what was typed: the token may be meant
      // literally, or the file may simply not be indexed.
      if (e.key === "Escape" && mention) {
        e.preventDefault();
        setMention(null);
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : matches.length - 1;
        setActive((index) => (index + step) % matches.length);
        return;
      }
      // Tab and Enter complete rather than send: a bare `/name` is
      // rarely what was meant, and sending an unknown one just errors.
      if (e.key === "Tab" || e.key === "Enter") {
        e.preventDefault();
        choose(matches[highlighted]!);
        return;
      }
    }
    if (e.key === "Escape" && replyingTo) {
      e.preventDefault();
      replyingTo.onCancel();
    }
  }

  /**
   * The same keys, ahead of vim. Escape is vim's while inserting, and leaves a
   * menu or a reply only from normal mode, where Enter has no line to break
   * and sends.
   */
  function onVimKey(e: KeyboardEvent) {
    if (e.target instanceof HTMLInputElement || e.nativeEvent.isComposing) return;
    const idle = field.current?.idle?.() ?? false;
    if (e.key === "Escape" && !idle) return;
    if (e.key === "Enter" && idle && !e.shiftKey) {
      e.preventDefault();
      send();
    } else {
      onKey(e);
    }
    if (e.defaultPrevented) e.stopPropagation();
  }

  return (
    <div className={`composer${wrapAt !== null ? " wrapped" : ""}`}>
      {modelDialog ? (
        <ModelDialog
          sessionId={sessionId}
          create={create}
          current={model}
          onClose={() => setModelDialog(false)}
        />
      ) : null}

      <CommandMenu entries={matches} active={highlighted} onPick={choose} />

      {replyingTo ? <ReplyBar {...replyingTo} /> : null}

      {images.length > 0 ? (
        <div className="attachments">
          {images.map((image, index) => (
            <img
              key={index}
              alt="attachment"
              title="Remove"
              src={`data:${image.mimeType};base64,${image.data}`}
              onClick={() => setImages(images.filter((_, i) => i !== index))}
            />
          ))}
        </div>
      ) : null}

      {files.length > 0 ? (
        <div className="attachments files">
          {files.map((file) => (
            <button
              key={file.id}
              type="button"
              className={`file-chip${file.error ? " failed" : ""}`}
              title={file.error ? `Upload failed: ${file.error}. Tap to remove.` : "Remove"}
              onClick={() => setFiles(files.filter((f) => f.id !== file.id))}
            >
              <span className="line">{isolate(file.name)}</span>
              <span className="muted">
                {file.error ? "failed" : file.path ? "" : "uploading…"}
              </span>
            </button>
          ))}
        </div>
      ) : null}

      {mode ? <span className="vim-mode">{mode}</span> : null}

      {VimField ? (
        // Captured, so the composer has a key or a pasted file before vim does.
        <div
          className="vim-field"
          onFocus={() => composing(true)}
          onBlur={(e) => {
            // Its own `/` line is still the field.
            if (!e.currentTarget.contains(e.relatedTarget)) composing(false);
          }}
          onPasteCapture={onPaste}
          onKeyDownCapture={onVimKey}
        >
          <VimField
            key={sessionId}
            text={text}
            placeholder={`Message ${recipient}`}
            focus={focused}
            field={field}
            onEdit={edit}
            onCaret={(caret) => setMention(mentionAt(text, caret))}
            onMode={setMode}
          />
        </div>
      ) : (
        <textarea
          ref={area}
          value={text}
          rows={1}
          placeholder={`Message ${recipient}`}
          onChange={(e) => edit(e.target.value, e.target.selectionStart ?? undefined)}
          // The caret can move without the text changing, which opens or closes
          // the picker just as much as typing does.
          onSelect={(e) => setMention(mentionAt(text, e.currentTarget.selectionStart ?? 0))}
          onFocus={() => composing(true)}
          onBlur={() => composing(false)}
          onPaste={onPaste}
          onKeyDown={onKey}
        />
      )}

      <div className="composer-actions">
        {/* Collapsed while typing: the pickers are one `/model` or `/thinking`
            away, and the room they take is transcript on a phone. */}
        <div className="composer-options">
        <label className="attach ghost icon" title="Attach images or files">
          <input
            type="file"
            multiple
            onChange={(e) => {
              void attach(e.target.files);
              // Same file twice in a row is a real case; without this the
              // second pick fires no change event.
              e.target.value = "";
            }}
          />
          <PlusIcon />
        </label>

        <ModelPicker sessionId={sessionId} create={create} current={model} />

        <ThinkingPicker
          sessionId={sessionId}
          current={thinkingLevel}
          levels={thinkingLevels ?? []}
          selectRef={thinkingSelect}
        />
        </div>

        <span className="spacer" />

        {/* Stop sits beside Send, not instead of it: the next turn can be
            queued while the agent still runs. */}
        {running ? (
          <button
            type="button"
            className="icon ghost stop"
            disabled={interrupting}
            aria-label={interrupting ? "stopping" : "stop"}
            onClick={onInterrupt}
          >
            <StopIcon />
          </button>
        ) : null}
        <button
          type="button"
          className="icon send"
          aria-label="send"
          disabled={!sendable}
          onClick={send}
        >
          <SendIcon />
        </button>
      </div>
    </div>
  );
}

/** Splits pi's `!` / `!!` prefix off a line, if it has one. */
function bashCommand(text: string): { command: string; excludeFromContext: boolean } | null {
  if (!text.startsWith("!")) return null;
  const excludeFromContext = text.startsWith("!!");
  const command = text.slice(excludeFromContext ? 2 : 1).trim();
  return command ? { command, excludeFromContext } : null;
}

// A phone photo is ~4000px and several megabytes; the model gains nothing
// from that and the outbox has to persist every byte of it as base64.
const MAX_EDGE = 1568;

async function readImage(file: File): Promise<ImageContent | null> {
  try {
    const shrunk = await downscale(file);
    if (shrunk) return shrunk;
    return { type: "image", data: await readBase64(file), mimeType: file.type };
  } catch {
    return null;
  }
}

/** Null when the image is already small enough, or cannot be decoded here. */
async function downscale(file: File): Promise<ImageContent | null> {
  if (typeof createImageBitmap !== "function") return null;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return null;
  }
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  if (scale === 1) {
    bitmap.close();
    return null;
  }

  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const context = canvas.getContext("2d");
  if (!context) {
    bitmap.close();
    return null;
  }
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();

  // JPEG regardless of the source: a screenshot re-encoded as PNG at this size
  // is still large, and none of this is archival.
  const data = canvas.toDataURL("image/jpeg", 0.85).split(",")[1] ?? "";
  return { type: "image", data, mimeType: "image/jpeg" };
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.readAsDataURL(file);
  });
}
