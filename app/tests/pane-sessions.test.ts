import { EventEmitter } from "node:events";
import serialize from "@xterm/addon-serialize";
import headless from "@xterm/headless";
import type { Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../server/errors.js";
import {
  PaneRegistry,
  TerminalSession,
  type Message,
  type PaneOutput,
} from "../server/pane-sessions.js";
import type { SshClient } from "../server/ssh-connect.js";
import type { MacLookupSettings } from "../server/wake-on-lan.js";
import { settings } from "./helpers.js";

const MS_PER_HOUR = 3_600_000;
const DETACHED_MS = settings.panes.detachedHours * MS_PER_HOUR;
const SCROLLBACK = settings.terminal.scrollback;
// Node's timers wait at most this long, so longer waits go in steps.
const MAX_TIMER_MS = 2 ** 31 - 1;
const SIZE: Message = { cols: 80, rows: 24 };
const LARGEST = { cols: settings.terminal.colsMax, rows: settings.terminal.rowsMax };
// What the stand-in shell's stream buffers, in bytes. Any size does.
const STREAM_BUFFER = 1000;

/** A page's socket, as a session sees it. */
class FakeOutput implements PaneOutput {
  readonly data: Buffer[] = [];
  readonly messages: object[] = [];
  reason: string | null = null;
  elsewhere = false;

  json(message: object): void {
    this.messages.push(message);
  }

  /** While held, what is sent counts as still on its way. */
  held: (() => void)[] | null = null;

  binary(data: Buffer, sent: () => void): void {
    this.data.push(data);
    if (this.held) this.held.push(sent);
    else sent();
  }

  release(): void {
    const held = this.held ?? [];
    this.held = null;
    for (const sent of held) sent();
  }

  end(reason: string, elsewhere = false): void {
    if (this.reason !== null) return;
    this.reason = reason;
    this.elsewhere = elsewhere;
  }

  get text(): string {
    return Buffer.concat(this.data).toString("utf8");
  }
}

/** An SSH client with a shell that the test writes output into. */
function fakeClient(): {
  client: SshClient;
  shell: EventEmitter & {
    setWindow: ReturnType<typeof vi.fn>;
    pause: ReturnType<typeof vi.fn>;
    resume: ReturnType<typeof vi.fn>;
    readableHighWaterMark: number;
  };
  ended: () => boolean;
  /** The options the shell was opened with. */
  shellOptions: () => unknown;
} {
  let shellOptions: unknown = null;
  const shell = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    write: vi.fn(),
    setWindow: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    readableHighWaterMark: STREAM_BUFFER,
  });
  let ended = false;
  const client = Object.assign(new EventEmitter(), {
    shell: (options: unknown, done: (error: Error | undefined, channel: unknown) => void) => {
      shellOptions = options;
      done(undefined, shell);
    },
    end: () => {
      ended = true;
    },
  });
  return { client: client as unknown as SshClient, shell, ended: () => ended, shellOptions: () => shellOptions };
}

async function terminal(
  registry: PaneRegistry,
  userId: number,
  out: PaneOutput,
  scrollback: () => number = () => SCROLLBACK,
  open: Message = SIZE,
) {
  const { client, shell, ended, shellOptions } = fakeClient();
  const session = new TerminalSession(userId, client, out, registry, scrollback, LARGEST);
  await session.start(open);
  return { session, shell, ended, shellOptions };
}

/** What a terminal of the same size shows after the given output, serialized. */
function screenAfter(output: string, scrollback = SCROLLBACK): Promise<string> {
  const screen = new headless.Terminal({
    cols: Number(SIZE.cols),
    rows: Number(SIZE.rows),
    scrollback,
    allowProposedApi: true,
  });
  const serializer = new serialize.SerializeAddon();
  screen.loadAddon(serializer as unknown as Parameters<typeof screen.loadAddon>[0]);
  return new Promise((resolve) => {
    screen.write(output, () => {
      resolve(serializer.serialize());
      screen.dispose();
    });
  });
}

describe("pane sessions", () => {
  const alice = 1;
  const bob = 2;
  let registry: PaneRegistry;

  let lifetime: number;

  beforeEach(() => {
    vi.useFakeTimers();
    lifetime = DETACHED_MS;
    registry = new PaneRegistry(() => lifetime);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("finds a session only for the user it belongs to", async () => {
    const { session } = await terminal(registry, alice, new FakeOutput());
    expect(registry.find(alice, session.id)).toBe(session);
    expect(registry.find(bob, session.id)).toBeNull();
  });

  it("keeps a detached session running until the time limit, then ends it", async () => {
    const out = new FakeOutput();
    const { session, ended } = await terminal(registry, alice, out);

    session.detach(out);
    vi.advanceTimersByTime(DETACHED_MS - 1);
    expect(ended()).toBe(false);
    expect(registry.find(alice, session.id)).toBe(session);

    vi.advanceTimersByTime(1);
    expect(ended()).toBe(true);
    expect(registry.find(alice, session.id)).toBeNull();
  });

  it("waits longer than one timer can, and ends exactly at the deadline", async () => {
    lifetime = 3 * MAX_TIMER_MS;
    const out = new FakeOutput();
    const { session, ended } = await terminal(registry, alice, out);

    session.detach(out);
    vi.advanceTimersByTime(lifetime - 1);
    expect(ended()).toBe(false);

    vi.advanceTimersByTime(1);
    expect(ended()).toBe(true);
  });

  it("ends a waiting session at a lowered lifetime", async () => {
    const out = new FakeOutput();
    const { session, ended } = await terminal(registry, alice, out);
    const shorter = Math.floor(DETACHED_MS / 2);

    session.detach(out);
    lifetime = shorter;
    registry.refresh();
    vi.advanceTimersByTime(shorter - 1);
    expect(ended()).toBe(false);

    vi.advanceTimersByTime(1);
    expect(ended()).toBe(true);
  });

  it("ends a waiting session at once when the lowered lifetime has already passed", async () => {
    const out = new FakeOutput();
    const { session, ended } = await terminal(registry, alice, out);

    session.detach(out);
    vi.advanceTimersByTime(DETACHED_MS - 1);
    lifetime = 1;
    registry.refresh();
    vi.advanceTimersByTime(0);

    expect(ended()).toBe(true);
  });

  it("keeps a waiting session past its old deadline when the lifetime is raised", async () => {
    const out = new FakeOutput();
    const { session, ended } = await terminal(registry, alice, out);

    session.detach(out);
    lifetime = DETACHED_MS * 2;
    registry.refresh();
    vi.advanceTimersByTime(DETACHED_MS);
    expect(ended()).toBe(false);

    vi.advanceTimersByTime(DETACHED_MS);
    expect(ended()).toBe(true);
  });

  it("stops the clock when a page attaches again", async () => {
    const out = new FakeOutput();
    const { session, ended } = await terminal(registry, alice, out);

    session.detach(out);
    vi.advanceTimersByTime(DETACHED_MS - 1);
    session.attach(new FakeOutput());
    vi.advanceTimersByTime(DETACHED_MS);

    expect(ended()).toBe(false);
  });

  it("tells the old page when another takes the session over", async () => {
    const first = new FakeOutput();
    const { session } = await terminal(registry, alice, first);

    session.attach(new FakeOutput());

    expect(first.reason).not.toBeNull();
    expect(first.elsewhere).toBe(true);
  });

  it("doesn't detach the new page when the old one leaves", async () => {
    const first = new FakeOutput();
    const { session, ended } = await terminal(registry, alice, first);

    session.attach(new FakeOutput());
    session.detach(first);
    vi.advanceTimersByTime(DETACHED_MS);

    expect(ended()).toBe(false);
  });

  it("ends the connection and tells the page, once", async () => {
    const out = new FakeOutput();
    const { session, ended } = await terminal(registry, alice, out);

    session.end("first");
    session.end("second");

    expect(ended()).toBe(true);
    expect(out.reason).toBe("first");
    expect(out.elsewhere).toBe(false);
    expect(registry.find(alice, session.id)).toBeNull();
  });

  it("ends for the page that closes its pane, even when its lost socket never detached", async () => {
    const { session, ended } = await terminal(registry, alice, new FakeOutput());

    session.closeFrom(session.attachment);

    expect(ended()).toBe(true);
    expect(registry.find(alice, session.id)).toBeNull();
  });

  it("ends for the page that closes its pane after detaching", async () => {
    const out = new FakeOutput();
    const { session, ended } = await terminal(registry, alice, out);

    session.detach(out);
    session.closeFrom(session.attachment);

    expect(ended()).toBe(true);
  });

  it("keeps running when a page closes a pane that another page took over", async () => {
    const { session, ended } = await terminal(registry, alice, new FakeOutput());
    const before = session.attachment;
    const second = new FakeOutput();

    session.attach(second);
    session.closeFrom(before);
    expect(ended()).toBe(false);

    session.detach(second);
    session.closeFrom(before);
    expect(ended()).toBe(false);
  });

  it("ends for a page that never attached only while no page shows it", async () => {
    const out = new FakeOutput();
    const { session, ended } = await terminal(registry, alice, out);

    session.closeFrom(null);
    expect(ended()).toBe(false);

    session.detach(out);
    session.closeFrom(null);
    expect(ended()).toBe(true);
  });

  it("ends the session when the shell exits", async () => {
    const { session, shell, ended } = await terminal(registry, alice, new FakeOutput());

    shell.emit("close");

    expect(ended()).toBe(true);
    expect(registry.find(alice, session.id)).toBeNull();
  });

  it("ends every session of one user, and only theirs", async () => {
    const mine = await terminal(registry, alice, new FakeOutput());
    const theirs = await terminal(registry, bob, new FakeOutput());

    registry.endForUser(alice, "gone");

    expect(mine.ended()).toBe(true);
    expect(theirs.ended()).toBe(false);
  });

  it("serves no files from a terminal", async () => {
    const { session } = await terminal(registry, alice, new FakeOutput());
    await expect(session.download("/", {} as Response)).rejects.toThrow(HttpError);
  });

  it("resizes the shell", async () => {
    const { session, shell } = await terminal(registry, alice, new FakeOutput());

    await session.handle({ type: "resize", cols: Number(SIZE.cols) + 1, rows: Number(SIZE.rows) + 1 });

    expect(shell.setWindow).toHaveBeenLastCalledWith(Number(SIZE.rows) + 1, Number(SIZE.cols) + 1, 0, 0);
  });

  it("cuts a resize past the largest size down to it", async () => {
    const { session, shell } = await terminal(registry, alice, new FakeOutput());

    await session.handle({ type: "resize", cols: LARGEST.cols + 1, rows: LARGEST.rows + 1 });

    expect(shell.setWindow).toHaveBeenLastCalledWith(LARGEST.rows, LARGEST.cols, 0, 0);
  });

  it("opens a shell no larger than the largest size", async () => {
    const tooLarge = { cols: LARGEST.cols + 1, rows: LARGEST.rows + 1 };
    const { shellOptions } = await terminal(registry, alice, new FakeOutput(), undefined, tooLarge);

    expect(shellOptions()).toMatchObject(LARGEST);
  });
});

// The server's terminal parses output on real timers, so these tests wait for it.
describe("terminal replay", () => {
  let registry: PaneRegistry;

  beforeEach(() => {
    registry = new PaneRegistry(() => DETACHED_MS);
  });

  it("sends live output to the attached page", async () => {
    const out = new FakeOutput();
    const { shell } = await terminal(registry, 1, out);

    shell.emit("data", Buffer.from("hello"));

    expect(out.text).toBe("hello");
  });

  it("gives a page that attaches the screen as it is, output from while it was away included", async () => {
    const first = new FakeOutput();
    const { session, shell } = await terminal(registry, 1, first);
    const before = "\x1b[31mbefore\x1b[0m\r\n";
    const away = "while away\r\n";

    shell.emit("data", Buffer.from(before));
    session.detach(first);
    shell.emit("data", Buffer.from(away));
    const second = new FakeOutput();
    session.attach(second);
    session.replay({});

    const expected = await screenAfter(before + away);
    await vi.waitFor(() => expect(second.text).toBe(expected));
  });

  it("restores a full-screen program's screen", async () => {
    const out = new FakeOutput();
    const { session, shell } = await terminal(registry, 1, out);
    const output = "shell prompt\r\n\x1b[?1049h\x1b[2J\x1b[Hfull screen";

    shell.emit("data", Buffer.from(output));
    const second = new FakeOutput();
    session.attach(second);
    session.replay({});

    const expected = await screenAfter(output);
    await vi.waitFor(() => expect(second.text).toBe(expected));
  });

  it("sends output that comes during the copy after it, in order", async () => {
    const out = new FakeOutput();
    const { session, shell } = await terminal(registry, 1, out);

    shell.emit("data", Buffer.from("before"));
    const second = new FakeOutput();
    session.attach(second);
    session.replay({});
    shell.emit("data", Buffer.from("after"));

    const copy = await screenAfter("before");
    await vi.waitFor(() => expect(second.text).toBe(copy + "after"));
  });

  it("resizes the shell to the attaching page's size", async () => {
    const out = new FakeOutput();
    const { session, shell } = await terminal(registry, 1, out);
    const cols = Number(SIZE.cols) + 1;
    const rows = Number(SIZE.rows) + 1;

    session.attach(new FakeOutput());
    session.replay({ cols, rows });

    expect(shell.setWindow).toHaveBeenLastCalledWith(rows, cols, 0, 0);
  });

  it("takes a changed scrollback in the server's copy, keeping the newest lines", async () => {
    let scrollback = SCROLLBACK;
    const lower = settings.terminal.scrollbackMin;
    const { session, shell } = await terminal(registry, 1, new FakeOutput(), () => scrollback);
    const output = Array.from({ length: SCROLLBACK + Number(SIZE.rows) }, (_, line) => `line ${line}\r\n`).join("");

    const full = await screenAfter(output);
    shell.emit("data", Buffer.from(output));
    // A first copy arrives once the server's terminal has parsed everything, with the full scrollback.
    const first = new FakeOutput();
    session.attach(first);
    session.replay({});
    await vi.waitFor(() => expect(first.text).toBe(full));
    scrollback = lower;
    registry.refresh();
    const second = new FakeOutput();
    session.attach(second);
    session.replay({});

    const expected = await screenAfter(output, lower);
    await vi.waitFor(() => expect(second.text).toBe(expected));
  });

  it("sends nothing to a page that left before its copy was ready", async () => {
    const out = new FakeOutput();
    const { session, shell } = await terminal(registry, 1, out);
    shell.emit("data", Buffer.from("before"));
    const second = new FakeOutput();
    const third = new FakeOutput();

    session.attach(second);
    session.replay({});
    session.attach(third);
    session.replay({});

    const expected = await screenAfter("before");
    await vi.waitFor(() => expect(third.text).toBe(expected));
    expect(second.text).toBe("");
  });
});

describe("terminal flow control", () => {
  const flood = "x".repeat(STREAM_BUFFER);
  let registry: PaneRegistry;

  beforeEach(() => {
    registry = new PaneRegistry(() => DETACHED_MS);
  });

  it("pauses the shell until the server's terminal has parsed its output", async () => {
    const { shell } = await terminal(registry, 1, new FakeOutput());

    shell.emit("data", Buffer.from(flood));

    expect(shell.pause).toHaveBeenCalledOnce();
    expect(shell.resume).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(shell.resume).toHaveBeenCalledOnce());
  });

  it("leaves the shell running for less than its stream buffers", async () => {
    const { shell } = await terminal(registry, 1, new FakeOutput());
    shell.emit("data", Buffer.from(flood.slice(1)));
    expect(shell.pause).not.toHaveBeenCalled();
  });

  it("keeps the shell paused until the page has been sent its output", async () => {
    const out = new FakeOutput();
    out.held = [];
    const { shell } = await terminal(registry, 1, out);

    shell.emit("data", Buffer.from(flood));
    await screenAfter(flood);
    expect(shell.resume).not.toHaveBeenCalled();

    out.release();
    await vi.waitFor(() => expect(shell.resume).toHaveBeenCalledOnce());
  });

  it("doesn't wait for a page that left", async () => {
    const out = new FakeOutput();
    out.held = [];
    const { session, shell } = await terminal(registry, 1, out);

    shell.emit("data", Buffer.from(flood));
    session.detach(out);

    await vi.waitFor(() => expect(shell.resume).toHaveBeenCalledOnce());
  });

  it("doesn't wait for a page that another took over from", async () => {
    const out = new FakeOutput();
    out.held = [];
    const { session, shell } = await terminal(registry, 1, out);

    shell.emit("data", Buffer.from(flood));
    session.attach(new FakeOutput());

    await vi.waitFor(() => expect(shell.resume).toHaveBeenCalledOnce());
  });
});

describe("a pane's MAC lookup", () => {
  const alice = 1;
  const MAC = "0a:1b:2c:3d:4e:5f";
  const lookup: MacLookupSettings = {
    ...settings.wakeOnLan.macLookup,
    pattern: "^(?<mac>\\S+) (?<card>.+)$",
    commands: [{ label: "test", command: "look {address}" }],
  };

  /**
   * A client reached on remoteAddress. Each command's channel prints what
   * reply gives, or never closes for null. An error refuses the channel.
   */
  function lookupClient(remoteAddress: string | undefined, reply: (command: string) => string | null | Error) {
    const closed = vi.fn();
    const client = Object.assign(new EventEmitter(), {
      _sock: remoteAddress === undefined ? undefined : { remoteAddress },
      end: vi.fn(),
      exec: (command: string, done: (error: Error | undefined, channel: unknown) => void) => {
        const answer = reply(command);
        if (answer instanceof Error) return done(answer, undefined);
        const channel = Object.assign(new EventEmitter(), {
          stderr: Object.assign(new EventEmitter(), { resume: vi.fn() }),
          close: closed,
        });
        done(undefined, channel);
        if (answer === null) return;
        channel.stderr.emit("data", Buffer.from("noise on stderr\n"));
        channel.emit("data", Buffer.from(answer));
        channel.emit("close");
      },
    });
    const session = new TerminalSession(alice, client as unknown as SshClient, new FakeOutput(), new PaneRegistry(() => 0), () => 1, LARGEST);
    return { session, closed };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks over the connection about the IP address it reached, in its plain form", async () => {
    const commands: string[] = [];
    const { session } = lookupClient("::ffff:192.0.2.7", (command) => {
      commands.push(command);
      return `${MAC} eth0\n`;
    });
    expect(await session.findMac(lookup)).toEqual({ mac: MAC, card: "eth0", lookup: "test", address: "192.0.2.7" });
    expect(commands).toEqual(["look 192.0.2.7"]);
  });

  it("drops the zone of an IPv6 address", async () => {
    const { session } = lookupClient("fe80::1%eth0", () => `${MAC} eth0\n`);
    expect((await session.findMac(lookup)).address).toBe("fe80::1");
  });

  it("refuses when the connection's address can't be told", async () => {
    const { session } = lookupClient(undefined, () => `${MAC} eth0\n`);
    await expect(session.findMac(lookup)).rejects.toThrow(HttpError);
  });

  it("says so when the host refuses to run the lookup", async () => {
    const { session } = lookupClient("192.0.2.7", () => new Error("no more channels"));
    await expect(session.findMac(lookup)).rejects.toThrow("no more channels");
  });

  it("closes a lookup that runs past the time limit, and says so", async () => {
    vi.useFakeTimers();
    const { session, closed } = lookupClient("192.0.2.7", () => null);
    const failure = session.findMac(lookup);
    const seen = expect(failure).rejects.toThrow(`${lookup.timeoutSeconds} seconds`);
    await vi.advanceTimersByTimeAsync(lookup.timeoutSeconds * 1000);
    await seen;
    expect(closed).toHaveBeenCalled();
  });
});
