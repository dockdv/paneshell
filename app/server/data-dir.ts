import fs from "node:fs";
import path from "node:path";

/**
 * Creates the data folder if needed, and checks that this process can write
 * to it and to the files already in it. Throws one readable message instead
 * of letting SQLite fail later with "unable to open database file".
 */
export function prepareDataDir(dir: string, files: readonly string[]): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, "");
    fs.rmSync(probe);
  } catch (error) {
    throw new Error(notWritable(dir, error));
  }
  for (const name of files) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    try {
      fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK);
    } catch (error) {
      throw new Error(notWritable(file, error));
    }
  }
}

function notWritable(target: string, error: unknown): string {
  const code = (error as { code?: string }).code ?? String(error);
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  const who = uid === undefined ? "this user" : `user ${uid}:${gid}`;
  const fix = uid === undefined ? "" : ` For a mounted host folder: chown -R ${uid}:${gid} <that folder>.`;
  return `Can't write to ${target} as ${who} (${code}). Make it writable for that user.${fix}`;
}
