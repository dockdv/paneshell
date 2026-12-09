import type { Db } from "./db.js";
import { HttpError } from "./errors.js";
import {
  ADJUSTABLE_SETTINGS,
  valueAt,
  type AdjustablePath,
  type AdjustableSetting,
  type Settings,
} from "./settings.js";

/** One adjustable setting as the settings window gets it. */
export interface ServerSettingView {
  path: AdjustablePath;
  label: string;
  unit: string;
  note: string;
  value: number;
  default: number;
  min: number;
  max: number;
}

/**
 * The settings an admin changes in the app, for everyone. A value saved in
 * the database overrides the settings file's default. A setting never
 * saved, or saved outside the file's current limits, gives the default.
 * Every setting goes through the same code, from its entry in
 * ADJUSTABLE_SETTINGS.
 */
export class ServerSettings {
  constructor(
    private readonly db: Db,
    private readonly settings: Settings,
  ) {}

  /** The value in effect. */
  value(path: AdjustablePath): number {
    return this.view(this.describe(path), this.saved()).value;
  }

  list(): ServerSettingView[] {
    const saved = this.saved();
    return ADJUSTABLE_SETTINGS.map((setting) => this.view(setting, saved));
  }

  /**
   * Saves the given values, keyed by path. Every value is checked before
   * any is saved. A value equal to the default is stored as no value, so
   * the setting follows the file's default.
   */
  save(values: unknown): ServerSettingView[] {
    if (!values || typeof values !== "object" || Array.isArray(values)) {
      throw new HttpError(400, "The settings must be an object");
    }
    const given = Object.entries(values as Record<string, unknown>);
    const checked = given.map(([path, value]) => {
      const setting = this.describe(path);
      const { min, max } = this.limits(setting);
      if (!(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max)) {
        throw new HttpError(400, `${setting.label} must be a whole number from ${min} to ${max}`);
      }
      return { setting, value };
    });
    const store = this.db.transaction(() => {
      const remove = this.db.prepare("DELETE FROM server_settings WHERE path = ?");
      const upsert = this.db.prepare(
        "INSERT INTO server_settings (path, value) VALUES (?, ?) ON CONFLICT (path) DO UPDATE SET value = excluded.value",
      );
      for (const { setting, value } of checked) {
        if (value === this.fileDefault(setting)) remove.run(setting.path);
        else upsert.run(setting.path, value);
      }
    });
    store();
    return this.list();
  }

  private view(setting: AdjustableSetting, saved: Map<string, number>): ServerSettingView {
    const { min, max } = this.limits(setting);
    const fallback = this.fileDefault(setting);
    const stored = saved.get(setting.path);
    const value = stored !== undefined && stored >= min && stored <= max ? stored : fallback;
    return {
      path: setting.path,
      label: setting.label,
      unit: setting.unit,
      note: setting.note,
      value,
      default: fallback,
      min,
      max,
    };
  }

  private describe(path: string): AdjustableSetting {
    const setting = ADJUSTABLE_SETTINGS.find((candidate) => candidate.path === path);
    if (!setting) throw new HttpError(400, `${path} isn't a setting that can be changed here`);
    return setting;
  }

  private limits(setting: AdjustableSetting): { min: number; max: number } {
    return {
      min: valueAt(this.settings, setting.min) as number,
      max: valueAt(this.settings, setting.max) as number,
    };
  }

  private fileDefault(setting: AdjustableSetting): number {
    return valueAt(this.settings, setting.path) as number;
  }

  private saved(): Map<string, number> {
    const rows = this.db.prepare("SELECT path, value FROM server_settings").all() as {
      path: string;
      value: number;
    }[];
    return new Map(rows.map((row) => [row.path, row.value]));
  }
}
