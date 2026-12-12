import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Settings } from "./settings.js";

const CERT_FILE = "tls-cert.pem";
const KEY_FILE = "tls-key.pem";
/** Always in a self-signed certificate, so the app works on the machine itself. */
const ALWAYS_NAMED = "localhost";
/** Host names, wildcards and IPv4/IPv6 addresses; nothing that could break the openssl arguments. */
const HOSTNAME = /^[A-Za-z0-9*.:-]+$/;

export interface TlsCredentials {
  cert: Buffer;
  key: Buffer;
}

/** HTTPS from a certificate and key the user provides as files. */
export class FileTls {
  constructor(
    readonly certFile: string,
    readonly keyFile: string,
  ) {}

  get description(): string {
    return `the certificate in ${this.certFile}`;
  }

  /** Reads the certificate and key. Called at start-up and again on SIGHUP. */
  load(): TlsCredentials {
    return { cert: fs.readFileSync(this.certFile), key: fs.readFileSync(this.keyFile) };
  }
}

/**
 * HTTPS from a self-signed certificate kept in the data folder. It is made
 * on first use, and made again once it expires or its host names change.
 */
export class SelfSignedTls extends FileTls {
  constructor(
    dataDir: string,
    readonly hostnames: readonly string[],
    private readonly validityDays: number,
  ) {
    super(path.join(dataDir, CERT_FILE), path.join(dataDir, KEY_FILE));
  }

  get description(): string {
    return `a self-signed certificate for ${this.hostnames.join(", ")}`;
  }

  load(): TlsCredentials {
    if (!this.isUsable()) this.generate();
    return super.load();
  }

  private isUsable(): boolean {
    if (!fs.existsSync(this.certFile) || !fs.existsSync(this.keyFile)) return false;
    try {
      const cert = new crypto.X509Certificate(fs.readFileSync(this.certFile));
      if (Date.parse(cert.validTo) <= Date.now()) return false;
      return sameNames(namesIn(cert), this.hostnames);
    } catch {
      return false;
    }
  }

  /** Writes a new EC P-256 key and certificate with openssl, then swaps them in. */
  private generate(): void {
    const certTemp = `${this.certFile}.new`;
    const keyTemp = `${this.keyFile}.new`;
    const altNames = this.hostnames
      .map((name) => (net.isIP(name) ? `IP:${name}` : `DNS:${name}`))
      .join(",");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        keyTemp,
        "-out",
        certTemp,
        "-days",
        String(this.validityDays),
        "-subj",
        `/CN=${this.hostnames[0]}`,
        "-addext",
        `subjectAltName=${altNames}`,
      ],
      { stdio: "pipe" },
    );
    fs.chmodSync(keyTemp, 0o600);
    fs.renameSync(keyTemp, this.keyFile);
    fs.renameSync(certTemp, this.certFile);
  }
}

/**
 * How the server should serve HTTPS, from the environment:
 * TLS_CERT_FILE and TLS_KEY_FILE give a certificate; TLS_DISABLED=true
 * serves plain HTTP, for use behind a proxy; otherwise a self-signed
 * certificate for TLS_HOSTNAMES. Null means plain HTTP.
 */
export function chooseTls(
  env: Record<string, string | undefined>,
  dataDir: string,
  settings: Settings,
): FileTls | null {
  const certFile = env.TLS_CERT_FILE;
  const keyFile = env.TLS_KEY_FILE;
  const disabled = flag(env.TLS_DISABLED, "TLS_DISABLED");
  if (certFile || keyFile) {
    if (!certFile || !keyFile) {
      throw new Error("Set both TLS_CERT_FILE and TLS_KEY_FILE, or neither");
    }
    if (disabled) {
      throw new Error("TLS_DISABLED can't be combined with TLS_CERT_FILE and TLS_KEY_FILE");
    }
    return new FileTls(certFile, keyFile);
  }
  if (disabled) return null;
  return new SelfSignedTls(
    dataDir,
    tlsHostnames(env.TLS_HOSTNAMES),
    settings.tls.selfSignedValidityDays,
  );
}

/** The names for a self-signed certificate: the comma-separated list, plus localhost. */
export function tlsHostnames(value: string | undefined): string[] {
  const names = (value ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  for (const name of names) {
    if (!HOSTNAME.test(name)) {
      throw new Error(`TLS_HOSTNAMES: "${name}" is not a host name or IP address`);
    }
  }
  return [...new Set([...names, ALWAYS_NAMED])];
}

function flag(value: string | undefined, name: string): boolean {
  if (value === undefined || value === "" || value === "false") return false;
  if (value === "true") return true;
  throw new Error(`${name} must be true or false`);
}

/** The names in a certificate's subjectAltName, such as "DNS:a, IP Address:1.2.3.4". */
function namesIn(cert: crypto.X509Certificate): string[] {
  return (cert.subjectAltName ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => entry.slice(entry.indexOf(":") + 1));
}

/** A name in the one form to compare it in. An IPv6 address has many, and a URL gives its shortest. */
function comparable(name: string): string {
  return net.isIPv6(name) ? new URL(`http://[${name}]`).hostname : name.toLowerCase();
}

function sameNames(found: readonly string[], wanted: readonly string[]): boolean {
  const have = new Set(found.map(comparable));
  const want = new Set(wanted.map(comparable));
  return have.size === want.size && [...want].every((name) => have.has(name));
}
