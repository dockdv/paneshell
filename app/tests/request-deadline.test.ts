import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requestDeadline, uploadIdleDeadline } from "../server/http-app.js";

const MS_PER_SECOND = 1000;

// Short limits, so the tests run fast. A body sent a byte per GAP takes
// longer than WHOLE, but never goes quiet for IDLE.
const WHOLE = 0.2;
const IDLE = 0.4;
const GAP = 0.1;
const BODY = "abcdefgh";

/** Reads the whole body, then answers. */
const answer: express.RequestHandler = (req, res) => {
  req.resume();
  req.once("end", () => res.json({ ok: true }));
};

/** An app with the limits, an ordinary route, an upload route, and a slow download. */
function testApp(): express.Express {
  const app = express();
  app.use(requestDeadline(WHOLE));
  app.post("/form", answer);
  app.post("/upload", uploadIdleDeadline(IDLE), answer);
  app.get("/download", async (_req, res) => {
    for (const part of BODY) {
      res.write(part);
      await delay(GAP * MS_PER_SECOND);
    }
    res.end();
  });
  return app;
}

function post(path: string, length: number): string {
  return `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n`;
}

/**
 * Sends a request by hand: its head, then its body a byte per GAP.
 * Resolves with what the server sent before the connection closed: empty
 * when the server dropped the request.
 */
async function exchange(port: number, head: string, body: string): Promise<string> {
  const socket = net.connect(port, "127.0.0.1");
  let received = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    received += chunk;
  });
  // Writing to a dropped connection fails, which is expected here.
  socket.on("error", () => {});
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  socket.write(head);
  for (const byte of body) {
    await delay(GAP * MS_PER_SECOND);
    if (socket.destroyed || socket.writableEnded) break;
    socket.write(byte);
  }
  await closed;
  return received;
}

describe("request deadlines", () => {
  let server: http.Server;
  let port: number;

  beforeEach(async () => {
    server = http.createServer(testApp());
    // As in the app: Node's own limit is off, and the middleware's apply.
    server.requestTimeout = 0;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it("drops an ordinary request whose body arrives too slowly", async () => {
    expect(await exchange(port, post("/form", BODY.length), BODY)).toBe("");
  });

  it("lets an upload take longer than the deadline while data keeps coming", async () => {
    expect(await exchange(port, post("/upload", BODY.length), BODY)).toMatch(/^HTTP\/1\.1 200/);
  });

  it("drops an upload once no data has come for the idle limit", async () => {
    const sent = BODY.slice(0, 1);
    expect(await exchange(port, post("/upload", BODY.length), sent)).toBe("");
  });

  it("never cuts off a response that takes longer than the deadline", async () => {
    const head = "GET /download HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
    const received = await exchange(port, head, "");
    expect(received).toMatch(/^HTTP\/1\.1 200/);
    for (const part of BODY) expect(received).toContain(`\r\n${part}\r\n`);
  });
});
