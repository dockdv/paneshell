import type { IncomingMessage } from "node:http";
import type { Server } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { SecretPrompt } from "./auth-methods.js";
import { readCookie, SESSION_COOKIE } from "./cookies.js";
import { messageOf } from "./errors.js";
import type { HostConnection, HostStore } from "./hosts.js";
import {
  FilesSession,
  TerminalSession,
  type Message,
  type PaneOutput,
  type PaneRegistry,
  type PaneSession,
} from "./pane-sessions.js";
import type { ServerSettings } from "./server-settings.js";
import type { SessionStore } from "./sessions.js";
import type { Settings } from "./settings.js";
import { connectSsh, type SshClient } from "./ssh-connect.js";

const SOCKET_PATH = "/ws";

export interface PaneSocketDeps {
  settings: Settings;
  serverSettings: ServerSettings;
  sessions: SessionStore;
  hosts: HostStore;
  panes: PaneRegistry;
}

type PaneFactory = (
  userId: number,
  client: SshClient,
  out: PaneOutput,
  deps: PaneSocketDeps,
) => PaneSession;

/** The kinds of pane a browser can open. A new kind is one more entry. */
const PANE_KINDS = new Map<string, PaneFactory>([
  [
    "terminal",
    (userId, client, out, deps) =>
      new TerminalSession(
        userId,
        client,
        out,
        deps.panes,
        () => deps.serverSettings.value("terminal.scrollback"),
        { cols: deps.settings.terminal.colsMax, rows: deps.settings.terminal.rowsMax },
      ),
  ],
  ["files", (userId, client, out, deps) => new FilesSession(userId, client, out, deps.panes)],
]);

/**
 * Accepts pane WebSockets on /ws, for signed-in users on this same site.
 * The server may be HTTP or HTTPS; both emit "upgrade".
 */
export function attachPaneSockets(server: Server, deps: PaneSocketDeps): void {
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const signedIn = authorizeUpgrade(req, deps.sessions);
    if (signedIn === null) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => new PaneSocket(ws, signedIn, deps));
  });
}

/** Who opened a socket, and the token of the sign-in they used. */
interface SignedIn {
  userId: number;
  token: string;
}

/**
 * The signed-in user, or null. The Origin must match the Host, so another
 * site can't open a shell with the user's cookie.
 */
function authorizeUpgrade(req: IncomingMessage, sessions: SessionStore): SignedIn | null {
  try {
    if (new URL(req.url ?? "", "http://localhost").pathname !== SOCKET_PATH) return null;
    const origin = req.headers.origin;
    if (!origin || new URL(origin).host !== req.headers.host) return null;
  } catch {
    return null;
  }
  const token = readCookie(req.headers.cookie, SESSION_COOKIE);
  const userId = sessions.userId(token);
  return token === undefined || userId === null ? null : { userId, token };
}

/**
 * One pane's WebSocket. The first message either opens the pane on a host,
 * or attaches to a session the user already has. Until a new pane is open
 * the socket also carries the host-key question, the sign-in prompts and
 * their answers.
 *
 * When the socket closes, its session only detaches: the page may come
 * back. A "close" message ends the session for good.
 *
 * When the sign-in it was opened with is ended, so is the socket.
 */
class PaneSocket implements PaneOutput {
  private session: PaneSession | null = null;
  private opening = false;
  private ended = false;
  private hostKeyAnswer: ((accept: boolean) => void) | null = null;
  private hostKeyProblem: string | null = null;
  private promptAnswer: ((answers: string[] | null) => void) | null = null;
  private readonly userId: number;
  private readonly stopWatching: () => void;

  constructor(
    private readonly ws: WebSocket,
    { userId, token }: SignedIn,
    private readonly deps: PaneSocketDeps,
  ) {
    this.userId = userId;
    this.stopWatching = deps.sessions.watch(userId, token, () => this.end("You were signed out"));
    ws.on("message", (data, isBinary) => this.receive(data, isBinary));
    ws.on("close", () => this.finish());
    ws.on("error", () => this.finish());
  }

  json(message: object): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  binary(data: Buffer, sent: () => void): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(data, { binary: true }, sent);
    else sent();
  }

  end(reason: string, elsewhere = false): void {
    if (this.ended) return;
    this.json({ type: "closed", reason, elsewhere });
    this.ws.close();
    this.finish();
  }

  private finish(): void {
    this.ended = true;
    this.stopWatching();
    this.hostKeyAnswer?.(false);
    this.hostKeyAnswer = null;
    this.promptAnswer?.(null);
    this.promptAnswer = null;
    this.session?.detach(this);
    this.session = null;
  }

  private receive(data: RawData, isBinary: boolean): void {
    // A closing socket can still deliver messages. None may open or attach to a session.
    if (isBinary || this.ended) return;
    let message: Message;
    try {
      message = JSON.parse(String(data)) as Message;
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;

    if (message.type === "open") {
      void this.open(message);
    } else if (message.type === "attach") {
      this.attach(message);
    } else if (message.type === "close") {
      this.session?.end("Closed");
    } else if (message.type === "hostkey-answer") {
      this.hostKeyAnswer?.(message.accept === true);
      this.hostKeyAnswer = null;
    } else if (message.type === "prompt-answer") {
      this.promptAnswer?.(stringList(message.answers));
      this.promptAnswer = null;
    } else if (this.session) {
      this.session
        .handle(message)
        .catch((error) => this.json({ type: "error", message: messageOf(error) }));
    }
  }

  /**
   * The new session is kept here as well as in this.session: if the page
   * leaves while the shell starts, this.session is cleared, and a start
   * that then fails must still end the session.
   */
  private async open(message: Message): Promise<void> {
    if (this.opening || this.session) return;
    this.opening = true;
    let session: PaneSession | null = null;
    try {
      const create = PANE_KINDS.get(String(message.kind));
      if (!create) throw new Error("Unknown pane kind");
      const host = this.deps.hosts.connection(this.userId, Number(message.hostId));
      const client = await connectSsh(
        host,
        this.deps.settings,
        (fingerprint) => this.checkHostKey(host, fingerprint),
        (prompts) => this.ask(prompts),
      );
      if (this.ended) {
        client.end();
        return;
      }
      session = create(this.userId, client, this, this.deps);
      this.session = session;
      await session.start(message);
      // A page that left while the shell started would never learn its id.
      if (this.ended) {
        session.end("The page went away");
        return;
      }
      this.json({ type: "ready", paneId: session.id, attachment: session.attachment, resumed: false });
    } catch (error) {
      const reason = this.hostKeyProblem ?? messageOf(error);
      if (session) session.end(reason);
      else this.end(reason);
    }
  }

  /**
   * Shows a session the user already has, taking it from any other page.
   * When it is gone, the page hears so and opens a new one instead.
   */
  private attach(message: Message): void {
    if (this.opening || this.session) return;
    const session = this.deps.panes.find(this.userId, String(message.paneId));
    if (!session || session.kind !== message.kind) {
      this.json({ type: "gone" });
      return;
    }
    this.session = session;
    session.attach(this);
    this.json({ type: "ready", paneId: session.id, attachment: session.attachment, resumed: true });
    try {
      session.replay(message);
    } catch (error) {
      this.json({ type: "error", message: messageOf(error) });
    }
  }

  /**
   * A key that matches the saved one is trusted. An unknown or changed key
   * is shown to the user, and saved if they trust it. With the page gone
   * there is nobody to ask, so it is refused.
   */
  private async checkHostKey(host: HostConnection, fingerprint: string): Promise<boolean> {
    if (host.hostKey === fingerprint) return true;
    if (this.ended) return false;
    const accept = await new Promise<boolean>((resolve) => {
      this.hostKeyAnswer = resolve;
      this.json({
        type: "hostkey",
        address: host.address,
        port: host.port,
        fingerprint,
        previous: host.hostKey,
      });
    });
    if (accept) {
      this.deps.hosts.trustHostKey(this.userId, host.id, fingerprint);
      // SSH checks the key again each time it renews its session keys, by
      // when no page may be there to answer.
      host.hostKey = fingerprint;
    } else {
      this.hostKeyProblem = "The host key was not trusted";
    }
    return accept;
  }

  /** Asks the browser for sign-in secrets. No answer, the wrong count, or a page that is gone is a cancel. */
  private async ask(prompts: SecretPrompt[]): Promise<string[]> {
    const answers = await new Promise<string[] | null>((resolve) => {
      if (this.ended) return resolve(null);
      this.promptAnswer = resolve;
      this.json({ type: "prompt", prompts });
    });
    if (answers === null || answers.length !== prompts.length) {
      throw new Error("Sign-in cancelled");
    }
    return answers;
  }
}

/** The value as a list of strings, or null when it is anything else. */
function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? value
    : null;
}
