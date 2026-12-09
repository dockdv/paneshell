import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

// The dev server forwards API and WebSocket calls to the app server, on the
// port the settings file gives it. The app serves HTTPS with a self-signed
// certificate by default, so the proxy does not verify it.
const settings = JSON.parse(readFileSync("config/settings.json", "utf8"));
const backend = `localhost:${settings.server.port}`;

export default defineConfig({
  root: "web",
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
  },
  server: {
    proxy: {
      "/api": { target: `https://${backend}`, secure: false },
      "/ws": { target: `wss://${backend}`, ws: true, secure: false },
    },
  },
});
