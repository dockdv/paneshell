import dgram from "node:dgram";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../server/errors.js";
import type { Settings } from "../server/settings.js";
import {
  findMac,
  parseMac,
  ping,
  wake,
  wakePacket,
  type MacLookupSettings,
  type RunOnHost,
  type WakeSettings,
} from "../server/wake-on-lan.js";
import { settings } from "./helpers.js";

const LOCAL = "127.0.0.1";
const MAC = "0a:1b:2c:3d:4e:5f";
// What the test's own ping commands print, and the pattern that reads it.
const REPLY_PATTERN = "took ([0-9.]+)";

// A wake packet, as the protocol fixes it.
const SYNC = Buffer.alloc(6, 0xff);
const MAC_REPEATS = 16;

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** The shipped wake settings with some changed. */
function withWake(changes: Partial<Settings["wakeOnLan"]>): WakeSettings {
  return { ...settings.wakeOnLan, ...changes };
}

// What the test's own MAC lookups print, and the pattern that reads it.
const FOUND_PATTERN = "^mac=(?<mac>\\S+) card=(?<card>.+)$";
const ADDRESS = "192.0.2.7";
const CARD = "Ethernet 2";

/** The shipped MAC lookup settings, with the test's own pattern and some changed. */
function withLookup(changes: Partial<MacLookupSettings> = {}): MacLookupSettings {
  return { ...settings.wakeOnLan.macLookup, pattern: FOUND_PATTERN, ...changes };
}

/**
 * A host that gives the outputs in turn, one per command, and keeps the
 * commands. Null stands for a command that runs out of time. Past the
 * outputs given, a command prints nothing.
 */
function host(...outputs: (string | null)[]): { run: RunOnHost; commands: string[] } {
  const commands: string[] = [];
  const run: RunOnHost = async (command) => {
    commands.push(command);
    const index = commands.length - 1;
    return index < outputs.length ? outputs[index] : "";
  };
  return { run, commands };
}

/** A ping command that runs Node: it prints its first argument, or fails. */
function nodePing(print: string | null): string[] {
  return print === null
    ? [process.execPath, "-e", "process.exit(1)"]
    : [process.execPath, "-e", "process.stdout.write(process.argv[1])", print];
}

async function until(condition: () => boolean): Promise<void> {
  for (let tries = 0; !condition() && tries < 100; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(condition()).toBe(true);
}

/** A UDP socket on this machine, and the packets it gets. */
async function udpListener(): Promise<{ port: number; packets: Buffer[] }> {
  const socket = dgram.createSocket("udp4");
  cleanups.push(() => socket.close());
  const packets: Buffer[] = [];
  socket.on("message", (packet) => packets.push(packet));
  await new Promise<void>((resolve) => socket.bind(0, LOCAL, () => resolve()));
  return { port: socket.address().port, packets };
}

describe("MAC addresses", () => {
  it.each(["0A:1B:2C:3D:4E:5F", "0a-1b-2c-3d-4e-5f", "0a1b.2c3d.4e5f", "0A1B2C3D4E5F", "  0a:1b:2c:3d:4e:5f  "])(
    "reads %s",
    (input) => {
      expect(parseMac(input)).toBe(MAC);
    },
  );

  it.each([undefined, null, "", "   "])("takes %j for none", (input) => {
    expect(parseMac(input)).toBeNull();
  });

  it.each(["0a:1b:2c:3d:4e", "0a:1b:2c:3d:4e:5f:60", "0g:1b:2c:3d:4e:5f", "0a:1b-2c:3d:4e:5f", "0a1b2c3d4e5", 42])(
    "refuses %j",
    (input) => {
      expect(() => parseMac(input)).toThrow(HttpError);
    },
  );
});

describe("the wake packet", () => {
  it("is the sync bytes, then the MAC address again and again", () => {
    const packet = wakePacket(MAC);
    const address = Buffer.from(MAC.replace(/:/g, ""), "hex");
    expect(packet).toEqual(Buffer.concat([SYNC, ...Array<Buffer>(MAC_REPEATS).fill(address)]));
  });
});

describe("waking", () => {
  it("sends the packets to the broadcast address and to the host", async () => {
    const listener = await udpListener();
    const using = withWake({ broadcastAddress: LOCAL, port: listener.port });

    await wake(LOCAL, MAC, using);
    // Here the broadcast address and the host are both this machine.
    const expected = using.packets * 2;
    await until(() => listener.packets.length === expected);
    for (const packet of listener.packets) expect(packet).toEqual(wakePacket(MAC));
  });

  it.each(["-f", "a;b", "a b", "$(reboot)", "a'b", ""])(
    "refuses the host address %j, which a command could misread",
    async (address) => {
      await expect(wake(address, MAC, settings.wakeOnLan)).rejects.toThrow(HttpError);
    },
  );
});

describe("pinging", () => {
  it("pings with the command from the settings, filling in its values, and reads the reply time", async () => {
    const using = withWake({ localPing: nodePing("took {timeoutSeconds}"), pingTimePattern: REPLY_PATTERN });
    expect(await ping(LOCAL, using)).toEqual({ alive: true, ms: using.pingTimeoutSeconds });
  });

  it("takes a reply without a time it can read for a reply all the same", async () => {
    const using = withWake({ localPing: nodePing("no time here"), pingTimePattern: REPLY_PATTERN });
    expect(await ping(LOCAL, using)).toEqual({ alive: true, ms: null });
  });

  it("takes a ping that fails for no reply", async () => {
    expect(await ping(LOCAL, withWake({ localPing: nodePing(null) }))).toEqual({ alive: false, ms: null });
  });

  it("says, for the user to see, when the ping program can't run", async () => {
    const using = withWake({ localPing: ["/nonexistent/ping", "{address}"] });
    const failure = ping(LOCAL, using);
    await expect(failure).rejects.toThrow(HttpError);
    await expect(failure).rejects.toThrow("Can't run");
  });

  it.each(["-f", "a;b", "a b", "$(reboot)", "a'b", ""])(
    "refuses the host address %j, which a command could misread",
    async (address) => {
      await expect(ping(address, withWake({ localPing: nodePing(null) }))).rejects.toThrow(HttpError);
    },
  );
});

describe("asking a host for its MAC address", () => {
  const found = `mac=${MAC.toUpperCase().replace(/:/g, "-")} card=${CARD}\r\n`;

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fills the address into each command and into the encoded script", async () => {
    const using = withLookup({
      commands: [
        { label: "first", command: "look {address}" },
        { label: "second", command: "shell {scriptUtf16Base64}", script: "find {address}" },
      ],
    });
    const { run, commands } = host("", found);
    expect(await findMac(ADDRESS, run, using)).toEqual({ mac: MAC, card: CARD, lookup: "second", address: ADDRESS });
    expect(commands[0]).toBe(`look ${ADDRESS}`);
    const encoded = commands[1].replace("shell ", "");
    expect(Buffer.from(encoded, "base64").toString("utf16le")).toBe(`find ${ADDRESS}`);
  });

  it("stops at the first lookup that finds one, in the order of the settings", async () => {
    const { run, commands } = host(found, found);
    const using = withLookup();
    expect((await findMac(ADDRESS, run, using)).lookup).toBe(using.commands[0].label);
    expect(commands).toHaveLength(1);
  });

  it("goes on past output whose MAC address isn't one", async () => {
    const using = withLookup({ commands: [{ label: "a", command: "{address}" }, { label: "b", command: "{address}" }] });
    const { run } = host(`mac=0a:1b card=${CARD}`, found);
    expect((await findMac(ADDRESS, run, using)).lookup).toBe("b");
  });

  it("refuses, naming the address and every lookup, when none finds a card", async () => {
    const using = withLookup();
    const failure = findMac(ADDRESS, host().run, using);
    await expect(failure).rejects.toThrow(HttpError);
    await expect(failure).rejects.toThrow(ADDRESS);
    for (const { label } of using.commands) await expect(failure).rejects.toThrow(label);
  });

  it("gives every lookup together the settings' time limit", async () => {
    vi.useFakeTimers();
    const using = withLookup({
      timeoutSeconds: 3,
      commands: [{ label: "a", command: "{address}" }, { label: "b", command: "{address}" }],
    });
    const timeouts: number[] = [];
    const run: RunOnHost = async (_command, timeoutMs) => {
      timeouts.push(timeoutMs);
      vi.advanceTimersByTime(1000);
      return timeouts.length === 1 ? "" : found;
    };
    await findMac(ADDRESS, run, using);
    expect(timeouts).toEqual([3000, 2000]);
  });

  it("says so when the host runs past the time limit", async () => {
    const using = withLookup();
    const failure = findMac(ADDRESS, host(null).run, using);
    await expect(failure).rejects.toThrow(HttpError);
    await expect(failure).rejects.toThrow(`${using.timeoutSeconds} seconds`);
  });

  it.each(["a;b", "$(reboot)", "a b", ""])("refuses the address %j, which a command could misread", async (address) => {
    const { run, commands } = host(found);
    await expect(findMac(address, run, withLookup())).rejects.toThrow(HttpError);
    expect(commands).toEqual([]);
  });
});
