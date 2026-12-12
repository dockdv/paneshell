import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { api } from "./api";
import { endClosedPanes, endSession } from "./closed-panes";
import { field, formatBytes, h, messageOf, showDialog } from "./dom";
import { chosenFont, loadFont } from "./terminal-settings";
import type { FileEntry, FoundMac, HostView, Me, PaneKind, PaneState, SecretPrompt } from "./types";

type Message = Record<string, unknown>;

// The escape sequence number (OSC 52) by which a program sets the terminal's clipboard.
const OSC_CLIPBOARD = 52;

// What Alt+arrow sends, so Alt+Left and Alt+Right move by a word in a shell.
// A Mac sends Meta+b and Meta+f; elsewhere Alt+arrow sends Ctrl+arrow.
// xterm.js leaves this mapping to the page.
const IS_MAC = navigator.platform.startsWith("Mac");
const ALT_ARROWS: Record<string, string> = IS_MAC
  ? { ArrowLeft: "\x1bb", ArrowRight: "\x1bf" }
  : { ArrowLeft: "\x1b[1;5D", ArrowRight: "\x1b[1;5C", ArrowUp: "\x1b[1;5A", ArrowDown: "\x1b[1;5B" };

// What a program may leave on in a terminal when its connection is lost: the
// alternate screen, the modes a soft reset clears, bracketed paste, and each
// kind of mouse report.
const LEAVE_ALTERNATE_SCREEN = "\x1b[?1049l";
const RESET_MODES = "\x1b[!p\x1b[?2004l\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1016l";

/** What a pane asks of the workspace that holds it. */
export interface PaneOwner {
  split(pane: Pane, direction: "row" | "column"): void;
  close(pane: Pane): void;
  focus(pane: Pane): void;
  /** Something the layout saves changed, such as the pane's session or folder. */
  changed(pane: Pane): void;
  /** A pane saved a change to a host. The host list and the panes get the hosts again. */
  hostsEdited(): void;
}

/**
 * One box in a tab: a title bar with split and close buttons, and a body
 * that each kind of pane fills in its own way.
 */
export abstract class Pane {
  readonly el = h("div", { class: "pane" });
  protected readonly body = h("div", { class: "pane-body" });
  private readonly titleEl = h("span", { class: "pane-title" });
  private readonly detailEl = h("span", { class: "pane-detail" });

  constructor(protected readonly owner: PaneOwner) {
    this.el.append(
      h(
        "div",
        { class: "pane-bar" },
        this.titleEl,
        this.detailEl,
        h("button", { class: "icon", title: "Split right", onclick: () => owner.split(this, "row") }, "⇥"),
        h("button", { class: "icon", title: "Split down", onclick: () => owner.split(this, "column") }, "⤓"),
        h("button", { class: "icon", title: "Close pane", onclick: () => owner.close(this) }, "✕"),
      ),
      this.body,
    );
    this.el.addEventListener("pointerdown", () => owner.focus(this));
    this.el.addEventListener("focusin", () => owner.focus(this));
  }

  abstract get title(): string;

  /** What the layout saves for this pane. */
  abstract get state(): PaneState;

  /** Whether opening a host should fill this pane instead of a new tab. */
  get replaceable(): boolean {
    return false;
  }

  /** Called once the pane is in the page. */
  mount(): void {
    this.titleEl.textContent = this.title;
  }

  /** A note shown after the title; empty hides it. */
  protected setDetail(text: string): void {
    this.detailEl.textContent = text;
  }

  /** Puts a button of the kind's own in the title bar, before the split and close buttons. */
  protected addToBar(button: HTMLElement): void {
    this.detailEl.after(button);
  }

  /** The user's hosts, as just loaded. A pane showing one of them takes it as it is now. */
  hostsChanged(_hosts: HostView[]): void {}

  dispose(): void {}

  setFocused(focused: boolean): void {
    this.el.classList.toggle("focused", focused);
  }

  /** The user's terminal font or size changed. Only a terminal shows it. */
  terminalChanged(): void {}
}

/** The pane a split creates. Opening a host from the sidebar fills it. */
export class EmptyPane extends Pane {
  get title(): string {
    return "Empty pane";
  }

  get state(): PaneState {
    return { kind: "empty" };
  }

  get replaceable(): boolean {
    return true;
  }

  mount(): void {
    super.mount();
    this.body.replaceChildren(h("p", { class: "hint" }, "Pick a host in the sidebar to open it here."));
  }
}

/**
 * A pane backed by its own WebSocket and an SSH session on the server. It
 * handles the connect, the host-key question, status and reconnecting; each
 * kind asks for sign-in secrets and handles its data and messages in its
 * own way.
 *
 * The session outlives the page. A pane that had one attaches to it again,
 * after a reload, on another computer or after signing in again; only
 * closing the pane ends it.
 */
abstract class ConnectedPane extends Pane {
  abstract readonly kind: PaneKind;
  protected paneId: string | null = null;
  /** The server's number for this page's hold on the session; null until it has one. */
  private attachment: number | null = null;
  private socket: WebSocket | null = null;
  private readonly status = h("div", { class: "pane-status" });
  /** Whether the status shows a button that connects again. */
  private canReconnect = false;
  /** Asks the host for its MAC address. Shown while connected; its colour tells whether the host has one saved. */
  private readonly macButton = h("button", { class: "icon mac", hidden: true, onclick: () => void this.fetchMac() }, "MAC");

  /** saved is the pane's state from the last layout, when it comes back after the page went away. */
  constructor(
    owner: PaneOwner,
    protected target: HostView,
    protected readonly me: Me,
    saved: PaneState | null = null,
  ) {
    super(owner);
    this.paneId = typeof saved?.paneId === "string" ? saved.paneId : null;
    this.addToBar(this.macButton);
    this.paintMac();
  }

  hostsChanged(hosts: HostView[]): void {
    const host = hosts.find((candidate) => candidate.id === this.target.id);
    if (!host) return;
    this.target = host;
    this.paintMac();
  }

  /** Orange while the host has no MAC address saved, green once it has. */
  private paintMac(): void {
    const saved = this.target.mac;
    this.macButton.classList.toggle("saved", saved !== null);
    this.macButton.classList.toggle("missing", saved === null);
    this.macButton.title =
      saved === null ? "Fetch the MAC address. None is saved yet." : `Fetch the MAC address. Saved: ${saved}`;
  }

  /** Asks the host, over this pane's connection, for the MAC address of the card it is reached on. */
  private async fetchMac(): Promise<void> {
    if (!this.paneId || this.macButton.disabled) return;
    this.macButton.disabled = true;
    try {
      this.offerMac(await api<FoundMac>("GET", `/api/panes/${this.paneId}/mac`));
    } catch (error) {
      showDialog({
        title: `MAC address of ${this.target.name}`,
        content: h("p", { class: "mac-error" }, messageOf(error)),
        submitLabel: "Try again",
        // Asks again once this dialog has closed.
        onSubmit: async () => {
          setTimeout(() => void this.fetchMac());
        },
      });
    } finally {
      this.macButton.disabled = false;
    }
  }

  /** Shows the MAC address the host gave, next to the saved one, and saves it on request. */
  private offerMac(found: FoundMac): void {
    const saved = this.target.mac;
    const row = (label: string, value: string): Node[] => [h("dt", {}, label), h("dd", {}, value)];
    showDialog({
      title: `MAC address of ${this.target.name}`,
      content: h(
        "dl",
        { class: "mac-found" },
        ...row("MAC address", found.mac),
        ...row("Network card", `${found.card} (${found.lookup})`),
        ...row("IP address", found.address),
        ...row("Saved now", saved === null ? "None" : saved === found.mac ? "The same" : saved),
      ),
      onSubmit: async () => {
        await api("PUT", `/api/hosts/${this.target.id}/mac`, { mac: found.mac });
        this.owner.hostsEdited();
      },
    });
  }

  get state(): PaneState {
    return { kind: this.kind, hostId: this.target.id, paneId: this.paneId };
  }

  mount(): void {
    super.mount();
    this.body.append(this.status);
    this.connect();
  }

  /**
   * Closing a pane ends its session. A page that only goes away leaves it
   * running. The socket may be down, or lost without the browser knowing
   * yet, so the session is also ended over HTTP, which is tried until it
   * works. The message still covers a pane that hasn't learned its id.
   */
  dispose(): void {
    this.send({ type: "close" });
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    if (this.paneId) endSession(this.me.user.id, this.paneId, this.attachment);
  }

  /** Extra fields for the open and attach messages. */
  protected abstract openParams(): Message;
  /** Called before a new session is opened, also in place of one that ended. */
  protected onOpening(): void {}
  /** resumed is true when the pane attached to a session that was already running. */
  protected abstract onReady(resumed: boolean): void;
  /** Shows a message that doesn't end the pane. */
  protected abstract notice(text: string): void;
  /** Asks the user the server's sign-in prompts. Null when they cancel. */
  protected abstract askSecrets(prompts: SecretPrompt[]): Promise<string[] | null>;
  protected onData(_data: Uint8Array): void {}
  protected onMessage(_message: Message): void {}
  protected onClosed(): void {}

  /** Sends a message; false when the connection is down. */
  protected send(message: Message): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  protected connect(): void {
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${scheme}//${location.host}/ws`);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    this.setDetail("");
    this.macButton.hidden = true;
    this.showStatus(`Connecting to ${this.target.name}…`);

    // A pane that had a session attaches to it again; the server says when it is gone.
    socket.onopen = () => {
      if (this.paneId) this.send({ type: "attach", kind: this.kind, paneId: this.paneId, ...this.openParams() });
      else this.open();
    };
    socket.onmessage = (event: MessageEvent) => {
      if (this.socket !== socket) return;
      if (event.data instanceof ArrayBuffer) this.onData(new Uint8Array(event.data));
      else this.receive(JSON.parse(String(event.data)) as Message);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.setDetail("");
      this.macButton.hidden = true;
      this.onClosed();
      if (!this.canReconnect) this.showStatus("Disconnected", "Reconnect");
    };
  }

  private receive(message: Message): void {
    switch (message.type) {
      case "hostkey":
        this.askHostKey(message);
        break;
      case "prompt":
        void this.answerPrompt(message);
        break;
      case "ready":
        this.paneId = String(message.paneId);
        this.attachment = Number(message.attachment);
        this.setDetail(this.target.address);
        this.macButton.hidden = false;
        this.hideStatus();
        this.onReady(message.resumed === true);
        this.owner.changed(this);
        // The server can be reached, perhaps again.
        void endClosedPanes(this.me.user.id);
        break;
      case "gone":
        this.macButton.hidden = true;
        this.paneId = null;
        this.attachment = null;
        this.owner.changed(this);
        this.open();
        break;
      case "closed":
        // Taken back, the session moves here again; otherwise a reconnect finds it gone and opens a new one.
        this.setDetail("");
        this.macButton.hidden = true;
        this.showStatus(String(message.reason), message.elsewhere === true ? "Take back" : "Reconnect");
        break;
      case "error":
        this.notice(String(message.message));
        break;
      default:
        this.onMessage(message);
    }
  }

  /**
   * Asks, inside the pane, whether to trust the server's host key. previous
   * is the saved key when the server's differs from it, and null on a first
   * connection. Cancel takes the focus, so a stray Enter never trusts a key.
   */
  private askHostKey(message: Message): void {
    const previous = typeof message.previous === "string" ? message.previous : null;
    const fingerprint = String(message.fingerprint);
    const changed = previous !== null;
    const answer = (accept: boolean): void => {
      if (this.send({ type: "hostkey-answer", accept })) {
        this.showStatus(accept ? `Connecting to ${this.target.name}…` : "Cancelling…");
      }
    };
    const title = changed ? "Host key changed" : "Verify the new host";
    const cancel = h("button", { onclick: () => answer(false) }, "Cancel");
    this.canReconnect = false;
    this.status.hidden = false;
    this.status.replaceChildren(
      h(
        "div",
        { class: changed ? "host-key changed" : "host-key", role: "alertdialog", "aria-label": title },
        h("h2", {}, title),
        h("p", { class: "host-key-address" }, `${String(message.address)}:${String(message.port)}`),
        h(
          "p",
          { class: "host-key-notice" },
          changed
            ? "The server's key is not the one you trusted before. The server may have been reinstalled, " +
                "or someone may be intercepting the connection. Accept only if you expected this change."
            : "This is the first connection to this host. Check that the fingerprint is the server's own " +
                "before you accept it.",
        ),
        previous === null ? null : this.fingerprintRow("Previous fingerprint", previous),
        this.fingerprintRow(changed ? "New fingerprint" : "Fingerprint", fingerprint),
        h(
          "div",
          { class: "actions" },
          h("span", { class: "spacer" }),
          cancel,
          h(
            "button",
            { class: changed ? "danger-fill" : "primary", onclick: () => answer(true) },
            changed ? "Accept new key" : "Accept and continue",
          ),
        ),
      ),
    );
    if (this.el.classList.contains("focused")) cancel.focus();
  }

  /** A labelled fingerprint with a button that copies it. */
  private fingerprintRow(label: string, value: string): HTMLElement {
    const copy: HTMLButtonElement = h(
      "button",
      {
        onclick: async () => {
          try {
            await this.clipboard().writeText(value);
            copy.textContent = "Copied";
          } catch (error) {
            copy.textContent = "Not copied";
            copy.title = messageOf(error);
          }
        },
      },
      "Copy",
    );
    return h(
      "div",
      { class: "fingerprint" },
      h("span", { class: "note" }, label),
      h("div", { class: "fingerprint-value" }, h("code", {}, value), copy),
    );
  }

  /** The browser's clipboard, which it offers only over HTTPS or on localhost. */
  protected clipboard(): Clipboard {
    if (!navigator.clipboard) throw new Error("The clipboard needs the app to be served over HTTPS.");
    return navigator.clipboard;
  }

  private open(): void {
    this.onOpening();
    this.send({ type: "open", kind: this.kind, hostId: this.target.id, ...this.openParams() });
  }

  /** The pane's own way of asking shows while the status is out of the way. */
  private async answerPrompt(message: Message): Promise<void> {
    const prompts = (Array.isArray(message.prompts) ? message.prompts : []) as SecretPrompt[];
    this.hideStatus();
    const answers = await this.askSecrets(prompts);
    if (this.send({ type: "prompt-answer", answers })) {
      this.showStatus(answers ? `Signing in to ${this.target.name}…` : "Cancelling…");
    }
  }

  /** action, when given, labels a button that connects again. */
  private showStatus(text: string, action?: string): void {
    this.canReconnect = action !== undefined;
    this.status.hidden = false;
    this.status.replaceChildren(
      h("p", {}, text),
      action ? h("button", { onclick: () => this.connect() }, action) : "",
    );
  }

  private hideStatus(): void {
    this.canReconnect = false;
    this.status.hidden = true;
    this.status.replaceChildren();
  }
}

export class TerminalPane extends ConnectedPane {
  readonly kind: PaneKind = "terminal";
  private readonly term: Terminal;
  private readonly fit = new FitAddon();
  private readonly screen = h("div", { class: "terminal" });
  private readonly observer = new ResizeObserver(() => this.refit());
  /** Takes the keys while a sign-in prompt is read, before the shell exists. */
  private reader: ((data: string) => void) | null = null;
  /** Ends the prompt being read without an answer, as when the connection is lost. */
  private dropRead: (() => void) | null = null;
  private disposed = false;

  constructor(owner: PaneOwner, target: HostView, me: Me, saved: PaneState | null = null) {
    super(owner, target, me, saved);
    this.term = new Terminal({
      scrollback: me.terminal.scrollback,
      fontSize: me.terminal.fontSize,
      cursorBlink: true,
      // On a Mac, Option+drag selects even when a program such as tmux takes the mouse.
      macOptionClickForcesSelection: true,
    });
    this.term.loadAddon(this.fit);
    this.term.onData((data) => {
      if (this.reader) this.reader(data);
      else this.send({ type: "input", data });
    });
    this.term.onResize(({ cols, rows }) => this.send({ type: "resize", cols, rows }));
    this.term.attachCustomKeyEventHandler((event) => this.clipboardKey(event) && this.altArrowKey(event));
    this.term.parser.registerOscHandler(OSC_CLIPBOARD, (data) => {
      this.hostCopied(data);
      return true;
    });
    // Copy on select: a selection is copied when the mouse button comes up,
    // even outside the pane. The browser allows a clipboard write right
    // after a click, not during a long drag.
    this.screen.addEventListener(
      "mousedown",
      () => {
        window.addEventListener(
          "mouseup",
          () => {
            if (this.term.hasSelection()) this.copy().catch(() => undefined);
          },
          { capture: true, once: true },
        );
      },
      true,
    );
  }

  get title(): string {
    return this.target.name;
  }

  mount(): void {
    this.body.append(this.screen);
    this.term.open(this.screen);
    this.refit();
    this.observer.observe(this.screen);
    super.mount();
    this.terminalChanged();
  }

  dispose(): void {
    this.disposed = true;
    this.observer.disconnect();
    this.term.dispose();
    super.dispose();
  }

  setFocused(focused: boolean): void {
    super.setFocused(focused);
    if (focused) this.term.focus();
  }

  /**
   * Takes the user's size at once, and their font once it has loaded:
   * xterm.js measures the font when it is set, so a font still loading
   * would be measured as its fallback. Each refit tells the shell the new
   * rows and columns. A later change, or closing the pane, overrides a
   * font still loading.
   */
  terminalChanged(): void {
    const font = chosenFont(this.me.terminal);
    this.term.options.fontSize = this.me.terminal.fontSize;
    this.refit();
    loadFont(font)
      .then(() => {
        if (this.disposed || chosenFont(this.me.terminal) !== font) return;
        this.term.options.fontFamily = font.family;
        this.refit();
      })
      .catch((error) => this.notice(messageOf(error)));
  }

  protected openParams(): Message {
    return { cols: this.term.cols, rows: this.term.rows };
  }

  /**
   * The last session may have ended with a full-screen program open. Its
   * modes are cleared, so the new one starts as a plain terminal. The text
   * and scrollback stay. Leaving the alternate screen also moves the
   * cursor, so that is only done from there.
   */
  protected onOpening(): void {
    if (this.term.buffer.active.type === "alternate") this.term.write(LEAVE_ALTERNATE_SCREEN);
    this.term.write(RESET_MODES);
  }

  /**
   * The shell exists now. It is told the size again, since the server drops
   * a resize sent before the shell starts, such as a refit when a font
   * finished loading during sign-in. An attached session sends its screen
   * next, so the old one is cleared first.
   */
  protected onReady(resumed: boolean): void {
    if (resumed) this.term.reset();
    this.send({ type: "resize", cols: this.term.cols, rows: this.term.rows });
    this.term.focus();
  }

  protected onData(data: Uint8Array): void {
    this.term.write(data);
  }

  protected notice(text: string): void {
    this.term.write(`\r\n\x1b[31m${text}\x1b[0m\r\n`);
  }

  /** A prompt being read has nobody to answer it any more. */
  protected onClosed(): void {
    this.dropRead?.();
  }

  /** Asks each prompt in the terminal, the way ssh does. */
  protected async askSecrets(prompts: SecretPrompt[]): Promise<string[] | null> {
    const answers: string[] = [];
    for (const { prompt, echo } of prompts) {
      const answer = await this.readLine(prompt, echo);
      if (answer === null) return null;
      answers.push(answer);
    }
    return answers;
  }

  /**
   * Reads one typed line. Hidden input shows nothing, as in ssh. Enter
   * sends, Backspace deletes, Ctrl+C cancels and resolves null. A lost
   * connection also resolves null, through dropRead.
   */
  private readLine(prompt: string, echo: boolean): Promise<string | null> {
    this.term.write(prompt.replace(/\r?\n/g, "\r\n"));
    this.term.focus();
    return new Promise((resolve) => {
      let line = "";
      const settle = (value: string | null): void => {
        this.reader = null;
        this.dropRead = null;
        resolve(value);
      };
      const done = (value: string | null): void => {
        this.term.write(value === null ? "^C\r\n" : "\r\n");
        settle(value);
      };
      this.dropRead = () => settle(null);
      this.reader = (data) => {
        // Arrow keys and other escape sequences have no meaning here.
        if (data.startsWith("\x1b")) return;
        for (const char of data) {
          if (char === "\r" || char === "\n") return done(line);
          if (char === "\x03") return done(null);
          if (char === "\x7f" || char === "\b") {
            if (line && echo) this.term.write("\b \b");
            line = Array.from(line).slice(0, -1).join("");
          } else if (char >= " ") {
            line += char;
            if (echo) this.term.write(char);
          }
        }
      };
    });
  }

  /** Fits the terminal to its box, unless the box is hidden in a background tab. */
  private refit(): void {
    if (this.screen.offsetWidth > 0 && this.screen.offsetHeight > 0) this.fit.fit();
  }

  /**
   * The clipboard keys. Ctrl+C copies when text is selected and clears the
   * selection; with nothing selected it stays an interrupt. Ctrl+Shift+C
   * copies. Ctrl+V and Ctrl+Shift+V paste, so no program gets a ^V from
   * them: a program that reads ^V as an image paste would fail over SSH.
   * Returning false keeps the key from the shell.
   */
  private clipboardKey(event: KeyboardEvent): boolean {
    if (event.type !== "keydown" || !event.ctrlKey || event.altKey || event.metaKey) return true;
    const key = event.key.toLowerCase();
    if (key === "c" && (event.shiftKey || this.term.hasSelection())) {
      event.preventDefault();
      if (this.term.hasSelection()) {
        this.copy().catch((error) => this.notice(messageOf(error)));
        if (!event.shiftKey) this.term.clearSelection();
      }
      return false;
    }
    if (key === "v") {
      event.preventDefault();
      this.paste().catch((error) => this.notice(messageOf(error)));
      return false;
    }
    return true;
  }

  /** Sends Alt+arrow as ALT_ARROWS maps it. Returning false keeps xterm.js's own sequence back. */
  private altArrowKey(event: KeyboardEvent): boolean {
    if (event.type !== "keydown" || !event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return true;
    const sequence = ALT_ARROWS[event.key];
    if (sequence === undefined) return true;
    event.preventDefault();
    this.term.input(sequence);
    return false;
  }

  private async copy(): Promise<void> {
    await this.clipboard().writeText(this.term.getSelection());
  }

  /**
   * A program on the host copied text, as tmux does with set-clipboard.
   * data is "<targets>;<base64 text>". Only writing is honoured: a read
   * request ("?") is ignored, so a host can never read the user's clipboard.
   * Bad data and a refused write are dropped quietly, like copy on select.
   */
  private hostCopied(data: string): void {
    const encoded = data.slice(data.indexOf(";") + 1);
    if (!data.includes(";") || encoded === "" || encoded === "?") return;
    try {
      const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
      this.clipboard()
        .writeText(new TextDecoder().decode(bytes))
        .catch(() => undefined);
    } catch {
      // Not base64, or no clipboard.
    }
  }

  /** Pastes as typing would, so a pasted line can also answer a sign-in prompt. */
  private async paste(): Promise<void> {
    this.term.paste(await this.clipboard().readText());
  }
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** A file browser over SFTP. Uploads and downloads go over HTTP. */
export class FilesPane extends ConnectedPane {
  readonly kind: PaneKind = "files";
  private cwd = "";
  private nextRequest = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly pathInput = h("input", { class: "path", spellcheck: "false" });
  private readonly message = h("div", { class: "files-message" });
  private readonly rows = h("tbody");
  private readonly picker = h("input", { type: "file", multiple: true, hidden: true });

  constructor(owner: PaneOwner, target: HostView, me: Me, saved: PaneState | null = null) {
    super(owner, target, me, saved);
    this.cwd = typeof saved?.path === "string" ? saved.path : "";
  }

  get title(): string {
    return `${this.target.name} · files`;
  }

  get state(): PaneState {
    return { ...super.state, path: this.cwd };
  }

  mount(): void {
    this.pathInput.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key === "Enter") void this.go(this.pathInput.value);
    });
    this.picker.addEventListener("change", () => void this.uploadPicked());
    this.body.append(
      h(
        "div",
        { class: "files-bar" },
        h("button", { title: "Parent folder", onclick: () => void this.go(parentOf(this.cwd)) }, "↑"),
        this.pathInput,
        h("button", { onclick: () => void this.go(this.cwd) }, "Refresh"),
        h("button", { onclick: () => void this.makeFolder() }, "New folder"),
        h("button", { onclick: () => this.picker.click() }, "Upload"),
        this.picker,
      ),
      this.message,
      h(
        "div",
        { class: "files-scroll" },
        h(
          "table",
          { class: "files" },
          h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Size"), h("th", {}, "Modified"), h("th"))),
          this.rows,
        ),
      ),
    );
    super.mount();
  }

  protected openParams(): Message {
    return {};
  }

  protected onReady(): void {
    void this.start();
  }

  protected onMessage(message: Message): void {
    if (message.type !== "sftp-result") return;
    const id = Number(message.id);
    const waiting = this.pending.get(id);
    if (!waiting) return;
    this.pending.delete(id);
    if (message.ok === true) waiting.resolve(message.data);
    else waiting.reject(new Error(String(message.error)));
  }

  protected onClosed(): void {
    for (const waiting of this.pending.values()) waiting.reject(new Error("The connection closed"));
    this.pending.clear();
  }

  protected notice(text: string): void {
    this.message.textContent = text;
  }

  /** A file pane has no terminal, so it asks in a dialog. */
  protected askSecrets(prompts: SecretPrompt[]): Promise<string[] | null> {
    return new Promise((resolve) => {
      let answers: string[] | null = null;
      const inputs = prompts.map(({ echo }) =>
        h("input", { type: echo ? "text" : "password", autocomplete: "off", spellcheck: "false" }),
      );
      const dialog = showDialog({
        title: `Sign in to ${this.target.name}`,
        content: h(
          "div",
          { class: "fields" },
          ...prompts.map(({ prompt }, index) => field(prompt.trim().replace(/:$/, ""), inputs[index])),
        ),
        submitLabel: "Sign in",
        onSubmit: async () => {
          answers = inputs.map((input) => input.value);
        },
      });
      dialog.addEventListener("close", () => resolve(answers));
    });
  }

  /** Opens the home folder the first time, and the last folder after a reconnect. */
  private async start(): Promise<void> {
    try {
      if (!this.cwd) this.cwd = await this.request<string>("home");
      await this.go(this.cwd);
    } catch (error) {
      this.notice(messageOf(error));
    }
  }

  private request<T>(op: string, args: Message = {}): Promise<T> {
    const id = this.nextRequest++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      if (!this.send({ type: "sftp", id, op, ...args })) {
        this.pending.delete(id);
        reject(new Error("Not connected"));
      }
    });
  }

  private async go(path: string): Promise<void> {
    try {
      this.show(path, await this.request<FileEntry[]>("list", { path }));
      this.notice("");
    } catch (error) {
      this.notice(messageOf(error));
    }
  }

  /** A symlink may point at a folder or a file: try listing it, else download it. */
  private async followLink(path: string, name: string): Promise<void> {
    try {
      this.show(path, await this.request<FileEntry[]>("list", { path }));
    } catch {
      h("a", { href: this.transferUrl("download", path), download: name }).click();
    }
  }

  private show(path: string, entries: FileEntry[]): void {
    this.cwd = path;
    this.owner.changed(this);
    this.pathInput.value = path;
    this.rows.replaceChildren(
      ...entries.map((entry) => {
        const full = joinPath(this.cwd, entry.name);
        const name = entry.dir
          ? h("button", { class: "link", onclick: () => void this.go(full) }, `📁 ${entry.name}`)
          : entry.link
            ? h("button", { class: "link", onclick: () => void this.followLink(full, entry.name) }, `↪ ${entry.name}`)
            : h("a", { href: this.transferUrl("download", full), download: entry.name }, entry.name);
        return h(
          "tr",
          {},
          h("td", {}, name),
          h("td", { class: "num" }, entry.dir ? "" : formatBytes(entry.size)),
          h("td", {}, new Date(entry.mtime * 1000).toLocaleString()),
          h(
            "td",
            { class: "row-actions" },
            h("button", { onclick: () => void this.rename(full, entry.name) }, "Rename"),
            h("button", { class: "danger", onclick: () => void this.remove(full, entry) }, "Delete"),
          ),
        );
      }),
    );
  }

  private transferUrl(action: "download" | "upload", path: string): string {
    return `/api/panes/${encodeURIComponent(this.paneId ?? "")}/${action}?path=${encodeURIComponent(path)}`;
  }

  private async uploadPicked(): Promise<void> {
    const files = [...(this.picker.files ?? [])];
    this.picker.value = "";
    // The user may open another folder while the files upload.
    const folder = this.cwd;
    const problems: string[] = [];
    for (const file of files) {
      if (file.size > this.me.maxUploadBytes) {
        problems.push(`${file.name} is over the ${formatBytes(this.me.maxUploadBytes)} upload limit`);
        continue;
      }
      this.notice(`Uploading ${file.name}…`);
      try {
        const response = await fetch(this.transferUrl("upload", joinPath(folder, file.name)), {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: file,
        });
        if (!response.ok) {
          const data = (await response.json().catch(() => ({}))) as { error?: string };
          problems.push(`${file.name}: ${data.error ?? response.statusText}`);
        }
      } catch (error) {
        // The connection was lost. The next file may still make it.
        problems.push(`${file.name}: ${messageOf(error)}`);
      }
    }
    await this.go(this.cwd);
    if (problems.length > 0) this.notice(problems.join(" · "));
  }

  private async makeFolder(): Promise<void> {
    const name = prompt("New folder name");
    if (!name) return;
    await this.change("mkdir", { path: joinPath(this.cwd, name) });
  }

  private async rename(path: string, current: string): Promise<void> {
    const name = prompt("New name", current);
    if (!name || name === current) return;
    await this.change("rename", { path, to: joinPath(this.cwd, name) });
  }

  private async remove(path: string, entry: FileEntry): Promise<void> {
    const extra = entry.dir ? " The folder must be empty." : "";
    if (!confirm(`Delete ${entry.name}?${extra}`)) return;
    await this.change("remove", { path, dir: entry.dir });
  }

  /** Runs a change on the server, then reloads the folder. */
  private async change(op: string, args: Message): Promise<void> {
    try {
      await this.request(op, args);
      await this.go(this.cwd);
    } catch (error) {
      this.notice(messageOf(error));
    }
  }
}

function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

function parentOf(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  return index <= 0 ? "/" : trimmed.slice(0, index);
}
