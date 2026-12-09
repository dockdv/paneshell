import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareDataDir } from "../server/data-dir.js";

// Root can write anywhere, so permission refusals can't be shown as root.
const isRoot = process.getuid?.() === 0;
const madeReadOnly: string[] = [];

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "paneshell-data-"));
}

/** Makes a path read-only, and remembers it so cleanup can undo that. */
function readOnly(target: string, mode: number): void {
  fs.chmodSync(target, mode);
  madeReadOnly.push(target);
}

describe("prepareDataDir", () => {
  afterEach(() => {
    for (const target of madeReadOnly.splice(0)) fs.chmodSync(target, 0o700);
  });

  it("creates a missing folder and leaves no probe file behind", () => {
    const dir = path.join(tempDir(), "nested", "data");
    prepareDataDir(dir, []);
    expect(fs.existsSync(dir)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("ignores listed files that don't exist yet", () => {
    expect(() => prepareDataDir(tempDir(), ["missing.db"])).not.toThrow();
  });

  it.skipIf(isRoot)("names the folder when it can't be written", () => {
    const dir = tempDir();
    readOnly(dir, 0o500);
    expect(() => prepareDataDir(dir, [])).toThrow(dir);
  });

  it.skipIf(isRoot)("names a listed file that can't be written", () => {
    const dir = tempDir();
    const file = path.join(dir, "app.db");
    fs.writeFileSync(file, "");
    readOnly(file, 0o400);
    expect(() => prepareDataDir(dir, ["app.db"])).toThrow(file);
  });
});
