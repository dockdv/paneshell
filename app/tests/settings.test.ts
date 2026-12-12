import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADJUSTABLE_SETTINGS,
  FIXED_RANGES,
  loadSettings,
  missingFontFiles,
  NAME_LISTS,
  SETTING_PATHS,
  valueAt,
} from "../server/settings.js";
import { SETTINGS_FILE } from "./helpers.js";

type Raw = Record<string, any>;

/** Loads the shipped settings after change has edited them. */
function loadEdited(change: (raw: Raw) => void): unknown {
  const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) as Raw;
  change(raw);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paneshell-settings-"));
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, JSON.stringify(raw));
  return loadSettings(file);
}

describe("settings", () => {
  it("accepts the shipped settings file", () => {
    expect(() => loadSettings(SETTINGS_FILE)).not.toThrow();
  });

  it.each([...SETTING_PATHS])("refuses a file without %s", (setting) => {
    const load = (): unknown =>
      loadEdited((raw) => {
        const keys = setting.split(".");
        const last = keys.pop() as string;
        let node = raw;
        for (const key of keys) node = node[key];
        delete node[last];
      });
    expect(load).toThrow(setting);
  });

  it.each(ADJUSTABLE_SETTINGS.map((setting) => [setting.path, setting] as const))(
    "refuses %s outside its own limits",
    (_path, setting) => {
      const shipped = loadSettings(SETTINGS_FILE);
      const min = valueAt(shipped, setting.min) as number;
      const max = valueAt(shipped, setting.max) as number;
      const set = (raw: Raw, dotted: string, value: number): void => {
        const keys = dotted.split(".");
        const last = keys.pop() as string;
        let node = raw;
        for (const key of keys) node = node[key];
        node[last] = value;
      };
      expect(min).toBeLessThanOrEqual(valueAt(shipped, setting.path) as number);
      expect(valueAt(shipped, setting.path) as number).toBeLessThanOrEqual(max);
      expect(() => loadEdited((raw) => set(raw, setting.path, max + 1))).toThrow(setting.path);
      expect(() => loadEdited((raw) => set(raw, setting.path, min - 1 > 0 ? min - 1 : max + 1))).toThrow(setting.path);
    },
  );

  it("offers a default font, and a default size within the limits", () => {
    const { terminal } = loadSettings(SETTINGS_FILE);
    expect(terminal.fonts.length).toBeGreaterThan(0);
    expect(terminal.fontSizeMin).toBeLessThanOrEqual(terminal.fontSize);
    expect(terminal.fontSize).toBeLessThanOrEqual(terminal.fontSizeMax);
  });

  it.each([
    ["no app section", (raw: Raw) => delete raw.app],
    ["no title", (raw: Raw) => delete raw.app.title],
    ["a blank title", (raw: Raw) => (raw.app.title = " ")],
    ["a title that isn't text", (raw: Raw) => (raw.app.title = 1)],
  ])("refuses %s", (_name, change) => {
    expect(() => loadEdited(change)).toThrow("app.title");
  });

  it.each([
    ["no font list", (raw: Raw) => delete raw.terminal.fonts],
    ["an empty font list", (raw: Raw) => (raw.terminal.fonts = [])],
    ["a font without a family", (raw: Raw) => delete raw.terminal.fonts[0].family],
    ["a font with an empty label", (raw: Raw) => (raw.terminal.fonts[0].label = " ")],
    ["a label twice", (raw: Raw) => raw.terminal.fonts.push({ ...raw.terminal.fonts[0] })],
    ["stylesheets that aren't a list", (raw: Raw) => (raw.terminal.fonts[0].stylesheets = "fonts/a/400.css")],
    ["a stylesheet outside the fonts folder", (raw: Raw) => (raw.terminal.fonts[0].stylesheets = ["../a/400.css"])],
    ["a stylesheet that isn't CSS", (raw: Raw) => (raw.terminal.fonts[0].stylesheets = ["fonts/a/400.woff2"])],
  ])("refuses %s", (_name, change) => {
    expect(() => loadEdited(change)).toThrow("terminal.fonts");
  });

  it.each([
    ["no key types", (raw: Raw) => delete raw.keys.types],
    ["an empty key type list", (raw: Raw) => (raw.keys.types = [])],
    ["a key type with an empty label", (raw: Raw) => (raw.keys.types[0].label = " ")],
    ["a key type label twice", (raw: Raw) => raw.keys.types.push({ ...raw.keys.types[0] })],
    ["a key type ssh2 can't make", (raw: Raw) => (raw.keys.types[0].type = "no-such-type")],
    ["key bits that aren't a positive whole number", (raw: Raw) => (raw.keys.types[0].bits = 0)],
  ])("refuses %s", (_name, change) => {
    expect(() => loadEdited(change)).toThrow("keys.types");
  });

  it.each([
    ["no key cipher", (raw: Raw) => delete raw.keys.cipher],
    ["a blank key cipher", (raw: Raw) => (raw.keys.cipher = " ")],
  ])("refuses %s", (_name, change) => {
    expect(() => loadEdited(change)).toThrow("keys.cipher");
  });

  describe.each([...NAME_LISTS])("%s", (list) => {
    /** Replaces the list's value with what change makes of it. */
    const edit =
      (change: (value: any) => unknown) =>
      (raw: Raw): void => {
        const keys = list.split(".");
        const last = keys.pop() as string;
        let node = raw;
        for (const key of keys) node = node[key];
        node[last] = change(node[last]);
      };

    it.each([
      ["missing", () => undefined],
      ["empty", () => []],
      ["not a list", (value: any) => value[0]],
      ["with a blank name", (value: any) => [...value, " "]],
      ["with a name twice", (value: any) => [...value, value[0]]],
    ])("is refused %s", (_name, change) => {
      expect(() => loadEdited(edit(change))).toThrow(list);
    });
  });

  it.each([
    ["a broadcast address that isn't IPv4", "broadcastAddress", (raw: Raw) => (raw.wakeOnLan.broadcastAddress = "all")],
    ["a port past the last one", "port", (raw: Raw) => (raw.wakeOnLan.port = 65536)],
    [
      "a ping that may wait as long as its command may run",
      "pingTimeoutSeconds",
      (raw: Raw) => (raw.wakeOnLan.pingTimeoutSeconds = raw.wakeOnLan.commandTimeoutSeconds),
    ],
    ["an empty local ping", "localPing", (raw: Raw) => (raw.wakeOnLan.localPing = [])],
    ["a local ping that isn't a list", "localPing", (raw: Raw) => (raw.wakeOnLan.localPing = "ping")],
    ["a local ping with a blank part", "localPing", (raw: Raw) => raw.wakeOnLan.localPing.push(" ")],
    ["a reply time pattern without a group", "pingTimePattern", (raw: Raw) => (raw.wakeOnLan.pingTimePattern = "time")],
    ["a reply time pattern that doesn't compile", "pingTimePattern", (raw: Raw) => (raw.wakeOnLan.pingTimePattern = "(")],
    ["a MAC pattern without the card group", "macLookup.pattern", (raw: Raw) => (raw.wakeOnLan.macLookup.pattern = "(?<mac>.+)")],
    ["a MAC pattern that doesn't compile", "macLookup.pattern", (raw: Raw) => (raw.wakeOnLan.macLookup.pattern = "(")],
    ["no MAC lookups", "macLookup.commands", (raw: Raw) => (raw.wakeOnLan.macLookup.commands = [])],
    ["a MAC lookup without a label", "macLookup.commands", (raw: Raw) => delete raw.wakeOnLan.macLookup.commands[0].label],
    ["a MAC lookup with a blank command", "macLookup.commands", (raw: Raw) => (raw.wakeOnLan.macLookup.commands[0].command = " ")],
    ["a MAC lookup with a blank script", "macLookup.commands", (raw: Raw) => (raw.wakeOnLan.macLookup.commands[0].script = " ")],
    [
      "two MAC lookups with one label",
      "macLookup.commands",
      (raw: Raw) => raw.wakeOnLan.macLookup.commands.push({ ...raw.wakeOnLan.macLookup.commands[0] }),
    ],
    [
      "a MAC lookup that doesn't use the address",
      "macLookup.commands",
      (raw: Raw) => (raw.wakeOnLan.macLookup.commands[0] = { label: "blind", command: "true" }),
    ],
  ])("refuses %s for waking", (_name, setting, change) => {
    expect(() => loadEdited(change)).toThrow(`wakeOnLan.${setting}`);
  });

  it("finds the bundled font stylesheets missing from the web folder", () => {
    const shipped = loadSettings(SETTINGS_FILE);
    // One bundled font of its own, so the test holds even if the shipped list bundles none.
    const extra = { label: shipped.terminal.fonts.map((font) => font.label).join("|"), family: "x", stylesheets: ["fonts/x/400.css"] };
    const settings = { ...shipped, terminal: { ...shipped.terminal, fonts: [...shipped.terminal.fonts, extra] } };
    const sheets = settings.terminal.fonts.flatMap((font) => font.stylesheets ?? []);
    const webDir = fs.mkdtempSync(path.join(os.tmpdir(), "paneshell-web-"));

    expect(missingFontFiles(settings, webDir)).toEqual(sheets);
    for (const sheet of sheets) {
      fs.mkdirSync(path.dirname(path.join(webDir, sheet)), { recursive: true });
      fs.writeFileSync(path.join(webDir, sheet), "");
    }
    expect(missingFontFiles(settings, webDir)).toEqual([]);
  });

  describe.each(FIXED_RANGES.map((range) => [range.path, range] as const))("%s", (_path, range) => {
    const set = (raw: Raw, dotted: string, value: number): void => {
      const keys = dotted.split(".");
      const last = keys.pop() as string;
      let node = raw;
      for (const key of keys) node = node[key];
      node[last] = value;
    };
    const defaultOf = (raw: Raw): number => valueAt(raw, range.path) as number;

    it("has its default within its limits in the shipped file", () => {
      const shipped = loadSettings(SETTINGS_FILE);
      expect(valueAt(shipped, range.min) as number).toBeLessThanOrEqual(defaultOf(shipped));
      expect(defaultOf(shipped)).toBeLessThanOrEqual(valueAt(shipped, range.max) as number);
    });

    it.each([
      ["a minimum above the default", (raw: Raw) => set(raw, range.min, defaultOf(raw) + 1)],
      ["a maximum below the default", (raw: Raw) => set(raw, range.max, defaultOf(raw) - 1)],
    ])("refuses %s", (_name, change) => {
      expect(() => loadEdited(change)).toThrow(range.path);
    });
  });
});
