import { execFile } from "node:child_process";
import dgram from "node:dgram";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { HttpError, messageOf } from "./errors.js";
import type { MacLookup, Settings } from "./settings.js";

// A wake packet: six bytes of FF, then the MAC address sixteen times.
const SYNC_BYTES = 6;
const SYNC_BYTE = 0xff;
const MAC_REPEATS = 16;

const MS_PER_SECOND = 1000;

// What this server answers when the wake, the ping or a MAC lookup can't be carried out.
export const CANT_REACH = 502;

// The ways people write a MAC address: in pairs with colons or dashes, in
// fours with dots, or as plain hex.
const MAC_FORMATS: readonly RegExp[] = [
  /^[0-9a-f]{2}([:-])[0-9a-f]{2}(?:\1[0-9a-f]{2}){4}$/i,
  /^[0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4}$/i,
  /^[0-9a-f]{12}$/i,
];

// What may stand in the ping command: host names, IP addresses with their
// zone, and numbers. No program takes one for an option.
const COMMAND_VALUE = /^[A-Za-z0-9_.:%][A-Za-z0-9_.:%-]*$/;

export type WakeSettings = Settings["wakeOnLan"];
export type MacLookupSettings = WakeSettings["macLookup"];

/** What a MAC lookup found: the MAC address, the network card, the lookup that found it, and the IP address asked about. */
export interface FoundMac {
  mac: string;
  card: string;
  lookup: string;
  address: string;
}

/**
 * Runs a command on a host and gives what it printed. Null when it runs
 * past timeoutMs. A command the host refuses to run is an error.
 */
export type RunOnHost = (command: string, timeoutMs: number) => Promise<string | null>;

/** One ping: whether the host replied, and in how many milliseconds when the output says. */
export interface PingResult {
  alive: boolean;
  ms: number | null;
}

/** What the ping program gave: whether it succeeded, and what it wrote. */
interface CommandResult {
  ok: boolean;
  output: string;
}

/**
 * A MAC address as aa:bb:cc:dd:ee:ff. Missing or blank means none, and
 * gives null. Anything else that isn't a MAC address is refused.
 */
export function parseMac(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = typeof value === "string" ? value.trim() : null;
  if (text === "") return null;
  if (text === null || !MAC_FORMATS.some((format) => format.test(text))) {
    throw new HttpError(400, "MAC address must be six pairs of hex digits, such as aa:bb:cc:dd:ee:ff");
  }
  const hex = text.replace(/[:.-]/g, "").toLowerCase();
  return (hex.match(/../g) ?? []).join(":");
}

/** The wake packet for mac, as parseMac gives it. */
export function wakePacket(mac: string): Buffer {
  const address = Buffer.from(mac.replace(/:/g, ""), "hex");
  return Buffer.concat([Buffer.alloc(SYNC_BYTES, SYNC_BYTE), ...Array<Buffer>(MAC_REPEATS).fill(address)]);
}

/**
 * Sends the wake packets for mac, as parseMac gives it, from this server
 * over UDP. Each goes to the broadcast address in the settings, and to
 * the host's own address. A send to the broadcast address that fails is
 * an error; one to the host's address may fail, since the network may
 * have forgotten where a sleeping host is.
 */
export async function wake(address: string, mac: string, settings: WakeSettings): Promise<void> {
  const target = commandValue(address);
  const packet = wakePacket(mac);
  const { packets, packetGapMs, broadcastAddress, port } = settings;
  for (let sent = 0; sent < packets; sent += 1) {
    if (sent > 0) await delay(packetGapMs);
    try {
      await sendUdp(packet, broadcastAddress, port);
    } catch (error) {
      throw new HttpError(CANT_REACH, `Couldn't send the wake packet: ${messageOf(error)}`);
    }
    await sendUdp(packet, target, port).catch(() => {});
  }
}

/**
 * Pings the host once from this server, with the program and arguments of
 * localPing, without a shell. {address} and {timeoutSeconds} stand for
 * their values. A ping that exits with 0 is a reply; pingTimePattern
 * finds its time in the output. A ping program that can't start is an
 * error; one that fails or runs too long is no reply.
 */
export async function ping(address: string, settings: WakeSettings): Promise<PingResult> {
  const values: Record<string, string> = {
    address: commandValue(address),
    timeoutSeconds: String(settings.pingTimeoutSeconds),
  };
  const [program, ...args] = settings.localPing.map((part) => fill(part, values));
  const result = await runHere(program, args, settings.commandTimeoutSeconds * MS_PER_SECOND);
  if (!result.ok) return { alive: false, ms: null };
  const match = new RegExp(settings.pingTimePattern).exec(result.output);
  const ms = match ? Number(match[1]) : NaN;
  return { alive: true, ms: Number.isFinite(ms) ? ms : null };
}

/**
 * Asks a host for the MAC address of its network card that holds address,
 * the IP address the connection reached. The lookups of the settings run
 * in turn, with run, until the pattern finds a MAC address and a card in
 * what one prints. Together they have the settings' time limit. A host
 * that no lookup finds the card on is a refusal.
 */
export async function findMac(address: string, run: RunOnHost, settings: MacLookupSettings): Promise<FoundMac> {
  const target = commandValue(address);
  const pattern = new RegExp(settings.pattern, "m");
  const deadline = Date.now() + settings.timeoutSeconds * MS_PER_SECOND;
  for (const lookup of settings.commands) {
    const left = deadline - Date.now();
    const output = left > 0 ? await run(lookupCommand(lookup, target), left) : null;
    if (output === null) {
      throw new HttpError(CANT_REACH, `The host didn't answer the MAC lookup within ${settings.timeoutSeconds} seconds`);
    }
    const groups = pattern.exec(output)?.groups;
    const mac = macOrNull(groups?.mac);
    if (mac && groups?.card) return { mac, card: groups.card.trim(), lookup: lookup.label, address: target };
  }
  throw new HttpError(
    404,
    `No network card on the host has ${target}, or its system isn't one the lookups know: ` +
      settings.commands.map(({ label }) => label).join(", "),
  );
}

/** The lookup's command with its values filled in. */
function lookupCommand(lookup: MacLookup, address: string): string {
  const script = fill(lookup.script ?? "", { address });
  return fill(lookup.command, {
    address,
    scriptUtf16Base64: Buffer.from(script, "utf16le").toString("base64"),
  });
}

/** The MAC address, as parseMac gives it, or null for anything that isn't one. */
function macOrNull(value: string | undefined): string | null {
  try {
    return parseMac(value);
  } catch {
    return null;
  }
}

/** The value, when it can stand in a command; else a refusal. */
function commandValue(value: string): string {
  if (!COMMAND_VALUE.test(value)) throw new HttpError(400, `"${value}" can't be used in a command`);
  return value;
}

/** The template with each {name} it knows replaced. Others stay as they are. */
function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
}

/** Runs a program on this server. One that can't start is an error; one that fails or runs too long is a failure. */
function runHere(program: string, args: string[], timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    execFile(program, args, { timeout: timeoutMs }, (error, stdout) => {
      if (error && typeof error.code === "string") {
        reject(new HttpError(CANT_REACH, `Can't run ${program} on this server: ${error.message}`));
      } else {
        resolve({ ok: !error, output: stdout });
      }
    });
  });
}

/** Sends one UDP packet, with broadcasts allowed. */
function sendUdp(packet: Buffer, address: string, port: number): Promise<void> {
  const socket = dgram.createSocket(net.isIPv6(address) ? "udp6" : "udp4");
  return new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(() => {
      socket.setBroadcast(true);
      socket.send(packet, port, address, (error) => (error ? reject(error) : resolve()));
    });
  }).finally(() => socket.close());
}
