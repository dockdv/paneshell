import crypto from "node:crypto";
// ssh2 is CommonJS: its runtime value comes in as the default import.
import ssh2 from "ssh2";
import type { Client, ConnectConfig } from "ssh2";
import type { AskUser } from "./auth-methods.js";
import type { HostConnection } from "./hosts.js";
import type { Settings } from "./settings.js";

export type SshClient = Client;

/** Decides whether to trust a server's host key, given its fingerprint. */
export type HostKeyCheck = (fingerprint: string) => Promise<boolean>;

/** The OpenSSH-style fingerprint of a raw host key: "SHA256:" and unpadded base64. */
export function hostKeyFingerprint(key: Buffer): string {
  const digest = crypto.createHash("sha256").update(key).digest("base64");
  return `SHA256:${digest.replace(/=+$/, "")}`;
}

/**
 * Opens an SSH connection, asking checkHostKey before trusting the server
 * and letting the sign-in method ask the user for secrets.
 *
 * The connect timeout counts only the time spent waiting for the server.
 * It stops while the user answers a question and starts again after.
 */
export function connectSsh(
  host: HostConnection,
  settings: Settings,
  checkHostKey: HostKeyCheck,
  ask: AskUser,
): Promise<SshClient> {
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client();
    const timeoutSeconds = settings.ssh.readyTimeoutSeconds;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      return true;
    };
    const startTimer = (): void => {
      if (settled) return;
      timer = setTimeout(() => {
        if (!settle()) return;
        reject(new Error(`No answer from the server within ${timeoutSeconds} seconds`));
        client.end();
      }, timeoutSeconds * 1000);
    };
    const waitForUser = <T>(question: () => Promise<T>): Promise<T> => {
      clearTimeout(timer);
      return question().finally(startTimer);
    };

    const config: ConnectConfig = {
      host: host.address,
      port: host.port,
      username: host.username,
      // Off: ssh2's own timer would also count the time the user takes.
      readyTimeout: 0,
      keepaliveInterval: settings.ssh.keepaliveIntervalSeconds * 1000,
      keepaliveCountMax: settings.ssh.keepaliveCountMax,
      hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
        waitForUser(() => checkHostKey(hostKeyFingerprint(key))).then(verify, () => verify(false));
      },
    };
    host.method.apply(config, client, host.secret, (prompts) => waitForUser(() => ask(prompts)));
    client.on("ready", () => {
      if (settle()) resolve(client);
    });
    // Stays attached for the client's whole life, so a late error never
    // goes unhandled. The pane session reports errors after the connect.
    client.on("error", (error) => {
      if (settle()) reject(error);
    });
    client.on("close", () => {
      if (settle()) reject(new Error("The server closed the connection"));
    });
    startTimer();
    client.connect(config);
  });
}
