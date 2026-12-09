import crypto from "node:crypto";
import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import serialize from "@xterm/addon-serialize";
import headless from "@xterm/headless";
import type { Request, Response } from "express";
import type { ClientChannel, SFTPWrapper } from "ssh2";
import { HttpError } from "./errors.js";
import type { SshClient } from "./ssh-connect.js";

// Both packages are CommonJS, so Node gives them to ESM as one default export.
const { Terminal: ScreenTerminal } = headless;
const { SerializeAddon } = serialize;
type Screen = InstanceType<typeof ScreenTerminal>;
type ScreenAddon = Parameters<Screen["loadAddon"]>[0];

// Node's timers wait at most 2^31 - 1 ms, so a longer wait goes in steps.
const MAX_TIMER_MS = 2 ** 31 - 1;

export type Message = Record<string, unknown>;

/** Where a pane session sends its output: the pane's WebSocket. */
export interface PaneOutput {
  json(message: object): void;
  binary(data: Buffer): void;
  /**
   * Ends the page's pane with a reason the user sees. elsewhere says another
   * page took the session over, so the page may offer to take it back.
   * Safe to call more than once.
   */
  end(reason: string, elsewhere?: boolean): void;
}

/** A detached session's wait: when it detached, and the timer for the current step. */
interface Wait {
  since: number;
  timer: NodeJS.Timeout;
}

/**
 * Every live pane session, by id. A session outlives the page that opened
 * it: with no page attached it keeps running for a while, so a reloaded
 * page, another computer, or the user signing in again can attach to it.
 *
 * lifetimeMs gives how long that is. It is read at every step, so a new
 * value applies to sessions already waiting.
 */
export class PaneRegistry {
  private readonly sessions = new Map<string, PaneSession>();
  private readonly waits = new Map<string, Wait>();

  constructor(private readonly lifetimeMs: () => number) {}

  add(session: PaneSession): void {
    this.sessions.set(session.id, session);
  }

  remove(session: PaneSession): void {
    this.sessions.delete(session.id);
    this.attached(session);
  }

  /** The user's session with that id, or null: another user's is never found. */
  find(userId: number, id: string): PaneSession | null {
    const session = this.sessions.get(id);
    return session && session.userId === userId ? session : null;
  }

  /** A page shows the session, so its clock stops. */
  attached(session: PaneSession): void {
    clearTimeout(this.waits.get(session.id)?.timer);
    this.waits.delete(session.id);
  }

  /** Starts the clock on a session no page shows. */
  detached(session: PaneSession): void {
    this.attached(session);
    const since = Date.now();
    this.waits.set(session.id, { since, timer: this.step(session, since) });
  }

  /**
   * Applies changed settings: each waiting session's deadline is worked
   * out again, and each session takes what it uses itself.
   */
  refresh(): void {
    for (const session of this.sessions.values()) {
      const wait = this.waits.get(session.id);
      if (wait) {
        clearTimeout(wait.timer);
        wait.timer = this.step(session, wait.since);
      }
      session.refresh();
    }
  }

  /** Ends every session of a user, as deleting the account does. */
  endForUser(userId: number, reason: string): void {
    for (const session of [...this.sessions.values()]) {
      if (session.userId === userId) session.end(reason);
    }
  }

  /** Waits until the deadline, or as long as one timer can. Then ends the session, or waits again. */
  private step(session: PaneSession, since: number): NodeJS.Timeout {
    const left = since + this.lifetimeMs() - Date.now();
    const timer = setTimeout(() => {
      const wait = this.waits.get(session.id);
      if (!wait) return;
      if (Date.now() >= wait.since + this.lifetimeMs()) session.end("Closed after being left unattended");
      else wait.timer = this.step(session, wait.since);
    }, Math.min(Math.max(left, 0), MAX_TIMER_MS));
    timer.unref();
    return timer;
  }
}

/**
 * What one browser pane runs over its own SSH connection. Each kind starts
 * its channel and handles its own messages; connecting, host-key checks,
 * attaching to a page and teardown are shared.
 */
export abstract class PaneSession {
  readonly id = crypto.randomBytes(16).toString("base64url");
  abstract readonly kind: string;
  private out: PaneOutput | null;
  private ended = false;

  constructor(
    readonly userId: number,
    protected readonly client: SshClient,
    out: PaneOutput,
    private readonly registry: PaneRegistry,
  ) {
    this.out = out;
    registry.add(this);
    client.on("close", () => this.end("The connection closed"));
    client.on("error", (error) => this.end(error.message));
  }

  abstract start(open: Message): Promise<void>;

  abstract handle(message: Message): Promise<void>;

  /**
   * Moves the session to another page. The page it had hears that the
   * session was opened elsewhere. The new page is set first, so the old
   * one's leaving can't detach it.
   */
  attach(out: PaneOutput): void {
    const previous = this.out;
    this.out = out;
    this.registry.attached(this);
    if (previous && previous !== out) previous.end("Opened elsewhere", true);
  }

  /** The page went away. The session keeps running, unseen, for a while. */
  detach(out: PaneOutput): void {
    if (this.out !== out || this.ended) return;
    this.out = null;
    this.registry.detached(this);
  }

  /**
   * Sends a newly attached page what it needs to show the session as it
   * is. open is the page's attach message.
   */
  replay(_open: Message): void {}

  /** Takes changed settings that the kind uses while it runs. */
  refresh(): void {}

  /** Ends the session and its connection, telling the page why. Safe to call more than once. */
  end(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.registry.remove(this);
    const out = this.out;
    this.out = null;
    out?.end(reason);
    this.client.end();
    this.released();
  }

  /** Only a file pane serves downloads. */
  async download(_path: string, _res: Response): Promise<void> {
    throw new HttpError(400, "That pane has no files");
  }

  /** Only a file pane takes uploads. */
  async upload(_path: string, _req: Request, _maxBytes: number): Promise<void> {
    throw new HttpError(400, "That pane has no files");
  }

  /** Frees what the kind holds beyond the connection, once the session has ended. */
  protected released(): void {}

  protected json(message: object): void {
    this.out?.json(message);
  }

  protected binary(data: Buffer): void {
    this.out?.binary(data);
  }
}

/**
 * A shell. Its output also runs through a terminal kept on the server, so
 * a page that attaches later gets the screen and scrollback as they are,
 * full-screen programs included.
 */
export class TerminalSession extends PaneSession {
  readonly kind = "terminal";
  private stream: ClientChannel | null = null;
  private screen: Screen | null = null;
  private readonly serializer = new SerializeAddon();
  /**
   * Output that came while a newly attached page waits for its copy of the
   * screen. It goes out after that copy, in order.
   */
  private waiting: Buffer[] | null = null;

  /** scrollback gives the scrollback in effect, in lines. */
  constructor(
    userId: number,
    client: SshClient,
    out: PaneOutput,
    registry: PaneRegistry,
    private readonly scrollback: () => number,
  ) {
    super(userId, client, out, registry);
  }

  async start(open: Message): Promise<void> {
    const cols = dimension(open.cols);
    const rows = dimension(open.rows);
    const stream = await new Promise<ClientChannel>((resolve, reject) => {
      this.client.shell({ term: "xterm-256color", cols, rows }, (error, channel) =>
        error ? reject(error) : resolve(channel),
      );
    });
    // The serialize addon reads the buffer through xterm.js's proposed API.
    this.screen = new ScreenTerminal({ cols, rows, scrollback: this.scrollback(), allowProposedApi: true });
    // The addon's typings name the browser Terminal; it works on the headless one.
    this.screen.loadAddon(this.serializer as unknown as ScreenAddon);
    stream.on("data", (data: Buffer) => this.output(data));
    stream.stderr.on("data", (data: Buffer) => this.output(data));
    stream.on("close", () => this.end("The shell exited"));
    this.stream = stream;
  }

  async handle(message: Message): Promise<void> {
    const stream = this.stream;
    if (!stream) return;
    if (message.type === "input" && typeof message.data === "string") {
      stream.write(message.data);
    } else if (message.type === "resize") {
      this.resize(message);
    }
  }

  /**
   * Sends the screen as it is, at the page's size when it gives one. The
   * server's terminal parses output a little later than it arrives, so the
   * copy is taken once everything before it is parsed. Output after that
   * waits, and follows the copy.
   */
  replay(open: Message): void {
    const screen = this.screen;
    if (!screen) return;
    if (open.cols !== undefined || open.rows !== undefined) this.resize(open);
    const waiting: Buffer[] = [];
    this.waiting = waiting;
    screen.write("", () => {
      // A later attach has its own copy coming.
      if (this.waiting !== waiting) return;
      this.waiting = null;
      this.binary(Buffer.from(this.serializer.serialize()));
      for (const data of waiting) this.binary(data);
    });
  }

  /** A new scrollback applies to the server's copy at once, keeping the newest lines. */
  refresh(): void {
    if (this.screen) this.screen.options.scrollback = this.scrollback();
  }

  protected released(): void {
    this.waiting = null;
    this.screen?.dispose();
    this.screen = null;
  }

  private output(data: Buffer): void {
    this.screen?.write(data);
    if (this.waiting) this.waiting.push(data);
    else this.binary(data);
  }

  /** Resizes the shell and the server's copy of its screen together. */
  private resize(message: Message): void {
    const cols = dimension(message.cols);
    const rows = dimension(message.rows);
    this.stream?.setWindow(rows, cols, 0, 0);
    this.screen?.resize(cols, rows);
  }
}

/** One entry of a folder listing, as the browser gets it. */
interface ListedEntry {
  name: string;
  dir: boolean;
  link: boolean;
  size: number;
  mtime: number;
}

/** The parts of an SFTP stat result this file uses. */
interface RemoteStats {
  size: number;
  mtime: number;
  mode: number;
}

type FileOperation = (sftp: SFTPWrapper, message: Message) => Promise<unknown>;

const FILE_OPERATIONS: Record<string, FileOperation> = {
  home: (sftp) => call<string>((done) => sftp.realpath(".", done)),
  list: (sftp, message) => listFolder(sftp, text(message.path)),
  mkdir: (sftp, message) => call((done) => sftp.mkdir(text(message.path), done)),
  rename: (sftp, message) =>
    call((done) => sftp.rename(text(message.path), text(message.to), done)),
  remove: (sftp, message) =>
    call((done) =>
      message.dir === true
        ? sftp.rmdir(text(message.path), done)
        : sftp.unlink(text(message.path), done),
    ),
};

/**
 * A file browser pane: an SFTP channel driven by request messages. Uploads
 * and downloads stream over HTTP instead; the HTTP routes find the session
 * in the registry by id.
 */
export class FilesSession extends PaneSession {
  readonly kind = "files";
  private sftp: SFTPWrapper | null = null;

  async start(): Promise<void> {
    this.sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      this.client.sftp((error, sftp) => (error ? reject(error) : resolve(sftp)));
    });
  }

  async handle(message: Message): Promise<void> {
    if (message.type !== "sftp") return;
    const op = text(message.op);
    try {
      if (!Object.hasOwn(FILE_OPERATIONS, op)) throw new Error("Unknown file operation");
      const data = await FILE_OPERATIONS[op](this.requireSftp(), message);
      this.json({ type: "sftp-result", id: message.id, ok: true, data });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.json({ type: "sftp-result", id: message.id, ok: false, error: reason });
    }
  }

  async download(path: string, res: Response): Promise<void> {
    const sftp = this.requireSftp();
    const stats = await call<RemoteStats>((done) => sftp.stat(path, done));
    if (isType(stats.mode, fs.constants.S_IFDIR)) {
      throw new HttpError(400, "Folders can't be downloaded");
    }
    const name = path.split("/").pop() || "download";
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", String(stats.size));
    res.setHeader(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    );
    await pipeline(sftp.createReadStream(path), res);
  }

  /**
   * Streams the request body to a remote file. The declared length is
   * checked up front; Node never reads past it.
   */
  async upload(path: string, req: Request, maxBytes: number): Promise<void> {
    const sftp = this.requireSftp();
    const declared = Number(req.headers["content-length"]);
    if (!Number.isFinite(declared)) {
      throw new HttpError(411, "The upload needs a Content-Length");
    }
    if (declared > maxBytes) {
      throw new HttpError(413, `Uploads are limited to ${maxBytes} bytes`);
    }
    await pipeline(req, sftp.createWriteStream(path));
  }

  private requireSftp(): SFTPWrapper {
    if (!this.sftp) throw new Error("The file connection isn't ready");
    return this.sftp;
  }
}

async function listFolder(sftp: SFTPWrapper, path: string): Promise<ListedEntry[]> {
  const entries = await call<{ filename: string; attrs: RemoteStats }[]>((done) =>
    sftp.readdir(path, done),
  );
  return entries
    .map((entry) => ({
      name: entry.filename,
      dir: isType(entry.attrs.mode, fs.constants.S_IFDIR),
      link: isType(entry.attrs.mode, fs.constants.S_IFLNK),
      size: entry.attrs.size,
      mtime: entry.attrs.mtime,
    }))
    .sort((a, b) =>
      a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1,
    );
}

function isType(mode: number, type: number): boolean {
  return (mode & fs.constants.S_IFMT) === type;
}

/** Turns an ssh2 callback call into a promise. */
function call<T = void>(
  run: (done: (error?: Error | null, value?: T) => void) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    run((error, value) => (error ? reject(error) : resolve(value as T)));
  });
}

function dimension(value: unknown): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new Error("Bad terminal size");
  return number;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
