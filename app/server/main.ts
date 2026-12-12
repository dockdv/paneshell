import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CredentialStore } from "./credentials.js";
import { prepareDataDir } from "./data-dir.js";
import { openDatabase } from "./db.js";
import { HostTransfer } from "./host-transfer.js";
import { HostStore } from "./hosts.js";
import { createApp } from "./http-app.js";
import { LoginLimiter } from "./login-limiter.js";
import { PaneRegistry } from "./pane-sessions.js";
import { attachPaneSockets } from "./pane-socket.js";
import { SecretBox } from "./secret-box.js";
import { ServerSettings } from "./server-settings.js";
import { SessionStore } from "./sessions.js";
import { loadSettings, missingFontFiles } from "./settings.js";
import { chooseTls } from "./tls.js";
import { UserService } from "./users.js";

// This file runs from dist/server, two levels below the app folder.
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const settings = loadSettings(
  process.env.SETTINGS_FILE ?? path.join(appRoot, "config", "settings.json"),
);
const dataDir = path.resolve(process.env.DATA_DIR ?? path.join(appRoot, "data"));
const DB_FILE = "paneshell.db";
const MS_PER_HOUR = 3_600_000;
try {
  prepareDataDir(dataDir, [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`]);
} catch (error) {
  // One clear line in the log, instead of a stack trace on every restart.
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

const webDir = path.join(appRoot, "dist", "web");
const missingFonts = missingFontFiles(settings, webDir);
if (missingFonts.length > 0) {
  // A font the settings offer but the build didn't bundle would never load.
  console.error(`These font stylesheets in the settings are not in ${webDir}: ${missingFonts.join(", ")}`);
  process.exit(1);
}

const db = openDatabase(path.join(dataDir, DB_FILE));
const users = new UserService(db, settings.terminal);
const serverSettings = new ServerSettings(db, settings);
const sessions = new SessionStore(db, serverSettings);
const box = SecretBox.load(dataDir, process.env.SECRET_KEY);
const credentials = new CredentialStore(db, box, settings);
const hosts = new HostStore(db, box, settings, credentials);
const hostTransfer = new HostTransfer(db, hosts, credentials, settings);
const panes = new PaneRegistry(() => serverSettings.value("panes.detachedHours") * MS_PER_HOUR);

const app = createApp({
  settings,
  serverSettings,
  users,
  sessions,
  hosts,
  credentials,
  hostTransfer,
  panes,
  limiter: new LoginLimiter(settings),
  webDir,
  trustProxy: trustProxy(process.env.TRUST_PROXY),
  version: process.env.APP_VERSION ?? "",
  // An empty APP_TITLE, as an image built without one carries, falls back to the setting.
  title: process.env.APP_TITLE?.trim() || settings.app.title,
});

const tls = chooseTls(process.env, dataDir, settings);
const server = tls ? https.createServer(tls.load(), app) : http.createServer(app);
// Off: Node's limit on receiving a whole request is one for every route, and
// would cut off a long upload. The app sets its own limits, route by route.
// Node's separate limit on receiving the headers stays.
server.requestTimeout = 0;
attachPaneSockets(server, { settings, serverSettings, sessions, hosts, panes });

if (tls && server instanceof https.Server) {
  // Renewed certificate files take effect on SIGHUP, without a restart.
  process.on("SIGHUP", () => {
    try {
      server.setSecureContext(tls.load());
      console.log(`Reloaded ${tls.description}`);
    } catch (error) {
      console.error("Could not reload the TLS certificate:", error);
    }
  });
}

const port = Number(process.env.PORT ?? settings.server.port);
const scheme = tls ? `HTTPS with ${tls.description}` : "plain HTTP";
server.listen(port, () => console.log(`Paneshell is listening on port ${port}, ${scheme}`));

// In a container this process is PID 1, which gets no default signal handling.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close();
    db.close();
    process.exit(0);
  });
}

/** Express wants a hop count as a number, and anything else as a string. */
function trustProxy(value: string | undefined): string | number | undefined {
  if (!value) return undefined;
  return /^\d+$/.test(value) ? Number(value) : value;
}
