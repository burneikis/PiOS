import type { ClientFrame, ServerFrameBody } from "@pios/protocol";
import type { Terminal, TerminalHost, TerminalListener, TerminalReplay } from "./terminals.ts";

/** Replay is cut into frames this size, so it interleaves with everything else. */
const REPLAY_CHARS = 64 * 1024;
/** Unsent bytes past which a shell stops being read for this socket. */
const BACKLOG_BYTES = 1024 * 1024;

type OpenFrame = Extract<ClientFrame, { type: "terminal_open" }>;

export interface TerminalSocket {
  send(frame: ServerFrameBody): void;
  /** Bytes the socket has yet to get rid of. */
  backlog(): number;
}

/** The shells streaming to one socket. */
export class TerminalLinks {
  private readonly host: TerminalHost;
  private readonly socket: TerminalSocket;
  private readonly attached = new Map<string, { terminal: Terminal; listener: TerminalListener }>();

  constructor(host: TerminalHost, socket: TerminalSocket) {
    this.host = host;
    this.socket = socket;
  }

  /**
   * Attaches the socket to a shell, starting it if need be, and replays what
   * the client does not hold. Nothing here is deduped: opening is idempotent
   * by id, and only a shell that has exited is ever replaced.
   */
  open({ commandId, terminalId, cwd, cols, rows, restart, since }: OpenFrame): void {
    const terminal = this.host.open(terminalId, { cwd, cols, rows, restart, since });
    this.detach(terminalId);
    const listener = this.listener(terminalId);
    const replay = terminal.attach(listener, since);
    this.attached.set(terminalId, { terminal, listener });

    this.socket.send({
      type: "terminal_attached",
      commandId,
      terminalId,
      instance: terminal.instance,
      offset: replay.offset,
      reset: replay.reset,
    });
    this.sendReplay(terminalId, replay);
    if (terminal.exited) return this.socket.send({ type: "terminal_exit", terminalId, ...terminal.exited });
    // The size may be the one it already had, which signals nothing.
    terminal.resize(cols, rows);
    if (replay.reset && replay.offset > 0) terminal.redraw();
  }

  detach(terminalId: string): void {
    const link = this.attached.get(terminalId);
    if (!link) return;
    link.terminal.detach(link.listener);
    this.attached.delete(terminalId);
  }

  detachAll(): void {
    for (const terminalId of [...this.attached.keys()]) this.detach(terminalId);
  }

  private listener(terminalId: string): TerminalListener {
    return {
      output: (data, offset) => this.socket.send({ type: "terminal_output", terminalId, offset, data }),
      exit: (info) => this.socket.send({ type: "terminal_exit", terminalId, ...info }),
      congested: () => this.socket.backlog() > BACKLOG_BYTES,
    };
  }

  private sendReplay(terminalId: string, replay: TerminalReplay): void {
    for (let at = 0; at < replay.data.length; at += REPLAY_CHARS) {
      this.socket.send({
        type: "terminal_output",
        terminalId,
        offset: replay.offset + at,
        data: replay.data.slice(at, at + REPLAY_CHARS),
      });
    }
  }
}
