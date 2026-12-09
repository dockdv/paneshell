import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// AES-256-GCM sizes, fixed by the algorithm.
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const PREFIX = "v1:";
const KEY_FILE = "secret.key";

/** Encrypts host secrets at rest with one app-wide key. */
export class SecretBox {
  constructor(private readonly key: Buffer) {
    if (key.length !== KEY_BYTES) {
      throw new Error(`The secret key must be ${KEY_BYTES} bytes`);
    }
  }

  /**
   * The key from SECRET_KEY (base64) when given, else from the data folder,
   * where a new random key is written the first time.
   */
  static load(dataDir: string, fromEnv: string | undefined): SecretBox {
    if (fromEnv) return new SecretBox(Buffer.from(fromEnv, "base64"));
    const file = path.join(dataDir, KEY_FILE);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, crypto.randomBytes(KEY_BYTES).toString("base64"), {
        mode: 0o600,
        flag: "wx",
      });
    }
    return new SecretBox(
      Buffer.from(fs.readFileSync(file, "utf8").trim(), "base64"),
    );
  }

  seal(plain: string): string {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return (
      PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64")
    );
  }

  open(sealed: string): string {
    if (!sealed.startsWith(PREFIX)) throw new Error("Unknown secret format");
    const raw = Buffer.from(sealed.slice(PREFIX.length), "base64");
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const body = raw.subarray(IV_BYTES + TAG_BYTES);
    const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString(
      "utf8",
    );
  }
}
