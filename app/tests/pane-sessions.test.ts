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
import { settings } from "./helpers.js";

const MS_PER_HOUR = 3_600_000;
const DETACHED_MS = settings.panes.detachedHours * MS_PER_HOUR;
const SCROLLBACK = settings.terminal.scrollback;
// Node's timers wait at most this long, so longer waits go in steps.
const MAX_TIMER_MS = 2 ** 31 - 1;
const SIZE: Message = { cols: 80, rows: 24 };

/** A page's socket, as a session sees it. */
class FakeOutput implements PaneOutput {
  readonly data: Buffer[] = [];
  readonly messages: object[] = [];
  reason: string | null = null;
  elsewhere = false;

  json(message: object): void {
    this.messages.push(message);
  }

  binary(data: Buffer): void {
    this.data.push(data);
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
  shell: EventEmitter & { setWindow: ReturnType<typeof vi.fn> };
  ended: () => boolean;
} {
  const shell = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    write: vi.fn(),
    setWindow: vi.fn(),
  });
  let ended = false;
  const client = Object.assign(new EventEmitter(), {
    shell: (_options: unknown, done: (error: Error | undefined, channel: unknown) => void) =>
      done(undefined, shell),
    end: () => {
      ended = true;
    },
  });
  return { client: client as unknown as SshClient, shell, ended: () => ended };
}

async function terminal(
  registry: PaneRegistry,
  userId: number,
  out: PaneOutput,
  scrollback: () => number = () => SCROLLBACK,
) {
  const { client, shell, ended } = fakeClient();
  const session = new TerminalSession(userId, client, out, registry, scrollback);
  await session.start(SIZE);
  return { session, shell, ended };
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
