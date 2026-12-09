import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ADJUSTABLE_SETTINGS, loadSettings, missingFontFiles, SETTING_PATHS, valueAt } from "../server/settings.js";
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

  it.each([
    ["a minimum above the default", (raw: Raw) => (raw.terminal.fontSizeMin = raw.terminal.fontSize + 1)],
    ["a maximum below the default", (raw: Raw) => (raw.terminal.fontSizeMax = raw.terminal.fontSize - 1)],
  ])("refuses %s", (_name, change) => {
    expect(() => loadEdited(change)).toThrow("terminal.fontSize");
  });
});
