import fs from "node:fs";
import net from "node:net";
import path from "node:path";

/**
 * A font a user may pick for terminals: its name in the list, and the CSS
 * font stack it stands for. A font the app bundles names its stylesheets,
 * as paths under the served web folder: fonts/<package>/<file>.css. A font
 * without them must be installed on the viewing computer.
 */
export interface TerminalFont {
  label: string;
  family: string;
  stylesheets?: string[];
}

/**
 * A kind of SSH key a user may generate: its name in the list, the key
 * type ssh2 makes, and its size in bits where that type takes one.
 */
export interface KeyKind {
  label: string;
  type: string;
  bits?: number;
}

/**
 * One way to ask a host for a network card's MAC address, run over SSH
 * on the host. label names the system it is for. In command and script,
 * {address} stands for the IP address the connection reached. In
 * command, {scriptUtf16Base64} stands for the script, filled in and
 * encoded the way PowerShell's -EncodedCommand takes it.
 */
export interface MacLookup {
  label: string;
  command: string;
  script?: string;
}

/** The algorithm lists a connection offers. */
export interface SshAlgorithms {
  kex: string[];
  serverHostKey: string[];
  cipher: string[];
  hmac: string[];
}

/** Every list of names the settings hold, each of which must have at least one. */
export const NAME_LISTS = [
  "ssh.algorithms.kex",
  "ssh.algorithms.serverHostKey",
  "ssh.algorithms.cipher",
  "ssh.algorithms.hmac",
  "keys.signInTypes",
] as const;

/** The key types ssh2 can generate. */
const GENERATED_KEY_TYPES = ["ed25519", "ecdsa", "rsa"];

// The UDP port range.
const MAX_PORT = 65535;

// The layout of a bundled font's stylesheet path, which the build's font copy follows.
const STYLESHEET_PATH = /^fonts\/[a-z0-9-]+\/[a-z0-9-]+\.css$/;

/** The tunable values of the app, read from config/settings.json. */
export interface Settings {
  /** title is the name the UI shows; APP_TITLE overrides it for one install. */
  app: { title: string };
  /**
   * The page layout, in CSS pixels. sidebarWidth is the sidebar's default
   * width; dragging its edge may set one between sidebarWidthMin and
   * sidebarWidthMax.
   */
  ui: { sidebarWidth: number; sidebarWidthMin: number; sidebarWidthMax: number };
  /** requestTimeoutSeconds is the time a request has to arrive whole; uploads have their own limit. */
  server: { port: number; requestTimeoutSeconds: number };
  tls: { selfSignedValidityDays: number };
  /**
   * sessionLifetimeHours is the default sign-in lifetime. secretConfirmMinutes
   * is how long a sign-in may show saved secrets after its password is
   * given. An admin may set either within its limits.
   */
  auth: {
    sessionLifetimeHours: number;
    sessionLifetimeHoursMin: number;
    sessionLifetimeHoursMax: number;
    secretConfirmMinutes: number;
    secretConfirmMinutesMin: number;
    secretConfirmMinutesMax: number;
    loginAttempts: { max: number; windowMinutes: number };
  };
  /**
   * algorithms lists, by OpenSSH name and in order of preference, the
   * only algorithms a connection may agree on. ssh2 checks the names.
   */
  ssh: {
    defaultPort: number;
    readyTimeoutSeconds: number;
    keepaliveIntervalSeconds: number;
    keepaliveCountMax: number;
    algorithms: SshAlgorithms;
  };
  /**
   * Terminals. fontSize is the default size; a user's own choice must lie
   * between fontSizeMin and fontSizeMax. The first font is the default.
   * scrollback is the default scrollback; an admin may set one within its
   * limits. colsMax and rowsMax are the largest terminal a page may ask
   * the server for: a larger size is cut down to them.
   */
  terminal: {
    scrollback: number;
    scrollbackMin: number;
    scrollbackMax: number;
    colsMax: number;
    rowsMax: number;
    fontSize: number;
    fontSizeMin: number;
    fontSizeMax: number;
    fonts: TerminalFont[];
  };
  /**
   * detachedHours is the default time a pane's session keeps running with
   * no page attached to it; an admin may set one within its limits.
   */
  panes: { detachedHours: number; detachedHoursMin: number; detachedHoursMax: number };
  /** uploadIdleSeconds is how long an upload may go without receiving data before it is dropped. */
  sftp: { maxUploadBytes: number; uploadIdleSeconds: number };
  /** Host export files: the import size limit, and scrypt's N, r and p for the passphrase. */
  transfer: {
    maxImportBytes: number;
    scrypt: { cost: number; blockSize: number; parallelization: number };
  };
  /**
   * SSH keys. types are the kinds a user may generate; the first is the
   * default. cipher is the OpenSSH cipher name that encrypts a key
   * generated with a passphrase. signInTypes are the OpenSSH key types a
   * private key may have to sign in. generateAttempts is how many keys
   * one request may make before it gives up on getting one that reads
   * back.
   */
  keys: { cipher: string; types: KeyKind[]; signInTypes: string[]; generateAttempts: number };
  /**
   * Waking hosts and pinging them, from this server. Each wake sends so
   * many packets to the UDP port, so far apart, to the broadcast address
   * and to the host's own. A ping waits so long for a reply, and the wake
   * window asks for the next one so long after. No ping may run longer
   * than commandTimeoutSeconds. localPing is the ping program and its
   * arguments, in which {address} and {timeoutSeconds} stand for their
   * values. pingTimePattern finds the reply time in its output, in its
   * first group.
   *
   * macLookup asks a connected host for the MAC address of the network
   * card it is reached on. Its commands are tried in turn, within
   * timeoutSeconds in all, until pattern, matched line by line, finds a
   * MAC address and a card name in what one prints, in the groups mac
   * and card.
   */
  wakeOnLan: {
    port: number;
    broadcastAddress: string;
    packets: number;
    packetGapMs: number;
    pingIntervalSeconds: number;
    pingTimeoutSeconds: number;
    commandTimeoutSeconds: number;
    pingTimePattern: string;
    localPing: string[];
    macLookup: { timeoutSeconds: number; pattern: string; commands: MacLookup[] };
  };
}

/** Every setting the app reads. Each must be a positive whole number. */
export const SETTING_PATHS = [
  "ui.sidebarWidth",
  "ui.sidebarWidthMin",
  "ui.sidebarWidthMax",
  "server.port",
  "server.requestTimeoutSeconds",
  "tls.selfSignedValidityDays",
  "auth.sessionLifetimeHours",
  "auth.sessionLifetimeHoursMin",
  "auth.sessionLifetimeHoursMax",
  "auth.secretConfirmMinutes",
  "auth.secretConfirmMinutesMin",
  "auth.secretConfirmMinutesMax",
  "auth.loginAttempts.max",
  "auth.loginAttempts.windowMinutes",
  "ssh.defaultPort",
  "ssh.readyTimeoutSeconds",
  "ssh.keepaliveIntervalSeconds",
  "ssh.keepaliveCountMax",
  "terminal.scrollback",
  "terminal.scrollbackMin",
  "terminal.scrollbackMax",
  "terminal.colsMax",
  "terminal.rowsMax",
  "terminal.fontSize",
  "terminal.fontSizeMin",
  "terminal.fontSizeMax",
  "panes.detachedHours",
  "panes.detachedHoursMin",
  "panes.detachedHoursMax",
  "sftp.maxUploadBytes",
  "sftp.uploadIdleSeconds",
  "transfer.maxImportBytes",
  "transfer.scrypt.cost",
  "transfer.scrypt.blockSize",
  "transfer.scrypt.parallelization",
  "wakeOnLan.port",
  "wakeOnLan.packets",
  "wakeOnLan.packetGapMs",
  "wakeOnLan.pingIntervalSeconds",
  "wakeOnLan.pingTimeoutSeconds",
  "wakeOnLan.commandTimeoutSeconds",
  "wakeOnLan.macLookup.timeoutSeconds",
  "keys.generateAttempts",
] as const;

/**
 * Settings with a default and limits in the settings file that only the
 * file sets, by path. The default must lie within the limits.
 */
export const FIXED_RANGES = [
  { path: "terminal.fontSize", min: "terminal.fontSizeMin", max: "terminal.fontSizeMax" },
  { path: "ui.sidebarWidth", min: "ui.sidebarWidthMin", max: "ui.sidebarWidthMax" },
] as const;

/**
 * The settings an admin can change in the app, for everyone. Each names
 * its default and its limits in the settings file, by path. The label,
 * unit and note are what the settings window shows. A new one is one more
 * entry.
 */
export const ADJUSTABLE_SETTINGS = [
  {
    path: "terminal.scrollback",
    min: "terminal.scrollbackMin",
    max: "terminal.scrollbackMax",
    label: "Terminal scrollback",
    unit: "lines",
    note: "The server's copy of each running terminal changes at once. Open pages use it once reloaded.",
  },
  {
    path: "panes.detachedHours",
    min: "panes.detachedHoursMin",
    max: "panes.detachedHoursMax",
    label: "Pane lifetime with no page showing it",
    unit: "hours",
    note: "Applies at once, also to panes already waiting.",
  },
  {
    path: "auth.sessionLifetimeHours",
    min: "auth.sessionLifetimeHoursMin",
    max: "auth.sessionLifetimeHoursMax",
    label: "Sign-in lifetime",
    unit: "hours",
    note: "Applies to new sign-ins. Each existing sign-in keeps its expiry.",
  },
  {
    path: "auth.secretConfirmMinutes",
    min: "auth.secretConfirmMinutesMin",
    max: "auth.secretConfirmMinutesMax",
    label: "Showing saved secrets after the password",
    unit: "minutes",
    note: "Applies the next time a password is given. A window already open keeps its end.",
  },
] as const;

export type AdjustableSetting = (typeof ADJUSTABLE_SETTINGS)[number];
export type AdjustablePath = AdjustableSetting["path"];

export function loadSettings(file: string): Settings {
  const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  const invalid = SETTING_PATHS.filter(
    (setting) => !isPositiveWholeNumber(valueAt(raw, setting)),
  );
  if (invalid.length > 0) {
    throw new Error(
      `${file}: these settings must be positive whole numbers: ${invalid.join(", ")}`,
    );
  }
  const title: unknown = valueAt(raw, "app.title");
  if (typeof title !== "string" || title.trim() === "") {
    throw new Error(`${file}: app.title must be a non-empty text`);
  }
  const settings = raw as Settings;
  if (!isFontList(settings.terminal.fonts)) {
    throw new Error(
      `${file}: terminal.fonts must be a list of fonts, each with a label and a family, and no label twice. ` +
        "A font's stylesheets, if any, must be paths like fonts/<package>/<file>.css",
    );
  }
  const cipher: unknown = valueAt(raw, "keys.cipher");
  if (typeof cipher !== "string" || cipher.trim() === "") {
    throw new Error(`${file}: keys.cipher must be a non-empty text`);
  }
  if (!isKeyKindList(valueAt(raw, "keys.types"))) {
    throw new Error(
      `${file}: keys.types must be a list of key types, each with a label and a type of ` +
        `${GENERATED_KEY_TYPES.join(", ")}, and no label twice. Bits, if any, must be a positive whole number`,
    );
  }
  const badLists = NAME_LISTS.filter((list) => !isNameList(valueAt(raw, list)));
  if (badLists.length > 0) {
    throw new Error(`${file}: these must be lists of non-empty names, at least one each: ${badLists.join(", ")}`);
  }
  for (const { min, path: setting, max } of [...FIXED_RANGES, ...ADJUSTABLE_SETTINGS]) {
    const [low, value, high] = [min, setting, max].map((key) => valueAt(raw, key) as number);
    if (!(low <= value && value <= high)) {
      throw new Error(`${file}: ${min}, ${setting} and ${max} must be in that order`);
    }
  }
  checkWakeOnLan(file, settings.wakeOnLan);
  return settings;
}

/** Checks what loadSettings can't by type alone in the wakeOnLan settings. */
function checkWakeOnLan(file: string, wake: Settings["wakeOnLan"]): void {
  const filled = (text: unknown): boolean => typeof text === "string" && text.trim() !== "";
  if (wake.port > MAX_PORT) throw new Error(`${file}: wakeOnLan.port must be at most ${MAX_PORT}`);
  if (!net.isIPv4(String(wake.broadcastAddress))) {
    throw new Error(`${file}: wakeOnLan.broadcastAddress must be an IPv4 address`);
  }
  if (wake.pingTimeoutSeconds >= wake.commandTimeoutSeconds) {
    throw new Error(`${file}: wakeOnLan.pingTimeoutSeconds must be less than wakeOnLan.commandTimeoutSeconds`);
  }
  if (!Array.isArray(wake.localPing) || wake.localPing.length === 0 || !wake.localPing.every(filled)) {
    throw new Error(`${file}: wakeOnLan.localPing must be a list of a program and its arguments`);
  }
  let groups = 0;
  try {
    // A pattern that only matches the empty text tells how many groups it has.
    groups = new RegExp(`${String(wake.pingTimePattern)}|`).exec("")!.length - 1;
  } catch {
    groups = 0;
  }
  if (!filled(wake.pingTimePattern) || groups < 1) {
    throw new Error(`${file}: wakeOnLan.pingTimePattern must be a regular expression with a group`);
  }
  checkMacLookup(file, wake.macLookup);
}

/** Checks the MAC lookup's pattern and commands. */
function checkMacLookup(file: string, lookup: Settings["wakeOnLan"]["macLookup"]): void {
  const filled = (text: unknown): boolean => typeof text === "string" && text.trim() !== "";
  let names: string[] = [];
  try {
    // A pattern that only matches the empty text tells which named groups it has.
    names = Object.keys(new RegExp(`${String(lookup.pattern)}|`, "m").exec("")!.groups ?? {});
  } catch {
    names = [];
  }
  if (!filled(lookup.pattern) || !names.includes("mac") || !names.includes("card")) {
    throw new Error(`${file}: wakeOnLan.macLookup.pattern must be a regular expression with the groups mac and card`);
  }
  const commands: unknown = lookup.commands;
  const labels = new Set<string>();
  const valid =
    Array.isArray(commands) &&
    commands.length > 0 &&
    commands.every((entry: Partial<MacLookup> | null) => {
      if (!entry || !filled(entry.label) || !filled(entry.command)) return false;
      if (entry.script !== undefined && !filled(entry.script)) return false;
      if (labels.has(entry.label!)) return false;
      labels.add(entry.label!);
      return `${entry.command} ${entry.script ?? ""}`.includes("{address}");
    });
  if (!valid) {
    throw new Error(
      `${file}: wakeOnLan.macLookup.commands must be a list of lookups, each with a label and a command, ` +
        "and no label twice. A script, if any, must not be empty. Each must use {address}",
    );
  }
}

/**
 * The bundled font stylesheets the settings name that webDir lacks. The
 * server refuses to start with any, since those fonts would never load.
 */
export function missingFontFiles(settings: Settings, webDir: string): string[] {
  return settings.terminal.fonts
    .flatMap((font) => font.stylesheets ?? [])
    .filter((sheet) => !fs.existsSync(path.join(webDir, sheet)));
}

/**
 * Whether value is a non-empty list of fonts with non-empty labels and
 * families, each label once, and stylesheet paths in the bundled layout.
 */
function isFontList(value: unknown): value is TerminalFont[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const filled = (text: unknown): boolean => typeof text === "string" && text.trim() !== "";
  const sheets = (list: unknown): boolean =>
    list === undefined ||
    (Array.isArray(list) && list.every((sheet) => typeof sheet === "string" && STYLESHEET_PATH.test(sheet)));
  const whole = value.every((font: unknown) => {
    const entry = font as Partial<TerminalFont> | null;
    return (
      entry !== null &&
      typeof entry === "object" &&
      filled(entry.label) &&
      filled(entry.family) &&
      sheets(entry.stylesheets)
    );
  });
  return whole && new Set(value.map((font: TerminalFont) => font.label)).size === value.length;
}

/**
 * Whether value is a non-empty list of key kinds with non-empty labels,
 * each label once, a type ssh2 generates, and bits that are a positive
 * whole number where given.
 */
function isKeyKindList(value: unknown): value is KeyKind[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const whole = value.every((kind: unknown) => {
    const entry = kind as Partial<KeyKind> | null;
    return (
      entry !== null &&
      typeof entry === "object" &&
      typeof entry.label === "string" &&
      entry.label.trim() !== "" &&
      typeof entry.type === "string" &&
      GENERATED_KEY_TYPES.includes(entry.type) &&
      (entry.bits === undefined || isPositiveWholeNumber(entry.bits))
    );
  });
  return whole && new Set(value.map((kind: KeyKind) => kind.label)).size === value.length;
}

/** Whether value is a non-empty list of non-empty texts, each once. */
function isNameList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((name) => typeof name === "string" && name.trim() !== "") &&
    new Set(value).size === value.length
  );
}

/** The value at a dotted path such as "terminal.scrollback", or undefined. */
export function valueAt(source: unknown, dotted: string): unknown {
  let node = source;
  for (const key of dotted.split(".")) {
    if (!node || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

function isPositiveWholeNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
