import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../server/db.js";
import { HttpError } from "../server/errors.js";
import { ServerSettings } from "../server/server-settings.js";
import { ADJUSTABLE_SETTINGS, valueAt, type AdjustableSetting, type Settings } from "../server/settings.js";
import { memoryDb, settings } from "./helpers.js";

function fileDefault(setting: AdjustableSetting): number {
  return valueAt(settings, setting.path) as number;
}

function limits(setting: AdjustableSetting): { min: number; max: number } {
  return { min: valueAt(settings, setting.min) as number, max: valueAt(settings, setting.max) as number };
}

/** A whole value within the limits that isn't the default. */
function otherValue(setting: AdjustableSetting): number {
  const { min, max } = limits(setting);
  return fileDefault(setting) === min ? max : min;
}

/** The shipped settings with one value at a dotted path replaced. */
function settingsWith(dotted: string, value: number): Settings {
  const copy = structuredClone(settings) as unknown as Record<string, unknown>;
  const keys = dotted.split(".");
  const last = keys.pop() as string;
  let node = copy;
  for (const key of keys) node = node[key] as Record<string, unknown>;
  node[last] = value;
  return copy as unknown as Settings;
}

function savedRows(db: Db): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM server_settings").get() as { n: number }).n;
}

describe("ServerSettings", () => {
  let db: Db;
  let server: ServerSettings;

  beforeEach(() => {
    db = memoryDb();
    server = new ServerSettings(db, settings);
  });

  it("gives the settings file's defaults and limits until an admin saves", () => {
    for (const setting of ADJUSTABLE_SETTINGS) {
      expect(server.value(setting.path)).toBe(fileDefault(setting));
    }
    expect(server.list()).toEqual(
      ADJUSTABLE_SETTINGS.map((setting) =>
        expect.objectContaining({
          path: setting.path,
          value: fileDefault(setting),
          default: fileDefault(setting),
          ...limits(setting),
        }),
      ),
    );
  });

  it("saves values within the limits and gives them back", () => {
    const values = Object.fromEntries(ADJUSTABLE_SETTINGS.map((setting) => [setting.path, otherValue(setting)]));

    server.save(values);

    for (const setting of ADJUSTABLE_SETTINGS) {
      expect(server.value(setting.path)).toBe(otherValue(setting));
      expect(new ServerSettings(db, settings).value(setting.path)).toBe(otherValue(setting));
    }
  });

  it("stores a value equal to the default as none, so it follows the file", () => {
    const [setting] = ADJUSTABLE_SETTINGS;
    server.save({ [setting.path]: otherValue(setting) });
    server.save({ [setting.path]: fileDefault(setting) });

    expect(savedRows(db)).toBe(0);
    expect(server.value(setting.path)).toBe(fileDefault(setting));
  });

  it("leaves settings that aren't given as they are", () => {
    const [first, second] = ADJUSTABLE_SETTINGS;
    server.save({ [first.path]: otherValue(first) });
    server.save({ [second.path]: otherValue(second) });

    expect(server.value(first.path)).toBe(otherValue(first));
  });

  it.each(ADJUSTABLE_SETTINGS.map((setting) => [setting.path, setting] as const))(
    "refuses %s outside its limits or not whole, saving nothing",
    (_path, setting) => {
      const { min, max } = limits(setting);
      const others = ADJUSTABLE_SETTINGS.filter((other) => other !== setting);
      for (const bad of [min - 1, max + 1, min + 0.5, String(min), null]) {
        const values = Object.fromEntries([
          ...others.map((other) => [other.path, otherValue(other)]),
          [setting.path, bad],
        ]);
        expect(() => server.save(values)).toThrow(HttpError);
      }
      expect(savedRows(db)).toBe(0);
    },
  );

  it("refuses a setting that can't be changed here, and values that aren't an object", () => {
    expect(() => server.save({ "server.port": 1 })).toThrow(HttpError);
    for (const values of [undefined, null, [], "x"]) {
      expect(() => server.save(values)).toThrow(HttpError);
    }
  });

  it.each(ADJUSTABLE_SETTINGS.map((setting) => [setting.path, setting] as const))(
    "falls back to the default when the file's limits stop allowing a saved %s",
    (_path, setting) => {
      const { min, max } = limits(setting);
      // A saved value at the far end from the default, then limits that end at the default.
      const saved = fileDefault(setting) === max ? min : max;
      if (saved === fileDefault(setting)) return;
      server.save({ [setting.path]: saved });
      const narrower = settingsWith(saved === max ? setting.max : setting.min, fileDefault(setting));

      expect(new ServerSettings(db, narrower).value(setting.path)).toBe(fileDefault(setting));
    },
  );
});
