import fs from "node:fs";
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

// The layout of a bundled font's stylesheet path, which the build's font copy follows.
const STYLESHEET_PATH = /^fonts\/[a-z0-9-]+\/[a-z0-9-]+\.css$/;

/** The tunable values of the app, read from config/settings.json. */
export interface Settings {
  /** title is the name the UI shows; APP_TITLE overrides it for one install. */
  app: { title: string };
  server: { port: number };
  tls: { selfSignedValidityDays: number };
  /** sessionLifetimeHours is the default sign-in lifetime; an admin may set one within its limits. */
  auth: {
    sessionLifetimeHours: number;
    sessionLifetimeHoursMin: number;
    sessionLifetimeHoursMax: number;
    loginAttempts: { max: number; windowMinutes: number };
  };
  ssh: {
    defaultPort: number;
    readyTimeoutSeconds: number;
    keepaliveIntervalSeconds: number;
    keepaliveCountMax: number;
  };
  /**
   * Terminals. fontSize is the default size; a user's own choice must lie
   * between fontSizeMin and fontSizeMax. The first font is the default.
   * scrollback is the default scrollback; an admin may set one within its
   * limits.
   */
  terminal: {
    scrollback: number;
    scrollbackMin: number;
    scrollbackMax: number;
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
  sftp: { maxUploadBytes: number };
  /** Host export files: the import size limit, and scrypt's N, r and p for the passphrase. */
  transfer: {
    maxImportBytes: number;
    scrypt: { cost: number; blockSize: number; parallelization: number };
  };
}

/** Every setting the app reads. Each must be a positive whole number. */
export const SETTING_PATHS = [
  "server.port",
  "tls.selfSignedValidityDays",
  "auth.sessionLifetimeHours",
  "auth.sessionLifetimeHoursMin",
  "auth.sessionLifetimeHoursMax",
  "auth.loginAttempts.max",
  "auth.loginAttempts.windowMinutes",
  "ssh.defaultPort",
  "ssh.readyTimeoutSeconds",
  "ssh.keepaliveIntervalSeconds",
  "ssh.keepaliveCountMax",
  "terminal.scrollback",
  "terminal.scrollbackMin",
  "terminal.scrollbackMax",
  "terminal.fontSize",
  "terminal.fontSizeMin",
  "terminal.fontSizeMax",
  "panes.detachedHours",
  "panes.detachedHoursMin",
  "panes.detachedHoursMax",
  "sftp.maxUploadBytes",
  "transfer.maxImportBytes",
  "transfer.scrypt.cost",
  "transfer.scrypt.blockSize",
  "transfer.scrypt.parallelization",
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
  const { fontSizeMin, fontSize, fontSizeMax } = settings.terminal;
  if (!(fontSizeMin <= fontSize && fontSize <= fontSizeMax)) {
    throw new Error(
      `${file}: terminal.fontSizeMin, terminal.fontSize and terminal.fontSizeMax must be in that order`,
    );
  }
  for (const { min, path: setting, max } of ADJUSTABLE_SETTINGS) {
    const [low, value, high] = [min, setting, max].map((key) => valueAt(raw, key) as number);
    if (!(low <= value && value <= high)) {
      throw new Error(`${file}: ${min}, ${setting} and ${max} must be in that order`);
    }
  }
  return settings;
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
