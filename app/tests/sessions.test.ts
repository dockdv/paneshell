import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServerSettings } from "../server/server-settings.js";
import { SessionStore } from "../server/sessions.js";
import { UserService } from "../server/users.js";
import { memoryDb, settings, validPassword } from "./helpers.js";

const MS_PER_HOUR = 3_600_000;

const LIFETIME = "auth.sessionLifetimeHours";

describe("SessionStore", () => {
  let sessions: SessionStore;
  let server: ServerSettings;
  let userId: number;

  beforeEach(async () => {
    const db = memoryDb();
    userId = (await new UserService(db, settings.terminal).create("alice", validPassword(), true)).id;
    server = new ServerSettings(db, settings);
    sessions = new SessionStore(db, server);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves a token to its user until it is deleted", () => {
    const { token } = sessions.create(userId);
    expect(sessions.userId(token)).toBe(userId);
    sessions.delete(token);
    expect(sessions.userId(token)).toBeNull();
  });

  it("ignores unknown and missing tokens", () => {
    expect(sessions.userId("not-a-token")).toBeNull();
    expect(sessions.userId(undefined)).toBeNull();
  });

  it("expires after the configured lifetime", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { token } = sessions.create(userId);
    vi.setSystemTime(Date.now() + settings.auth.sessionLifetimeHours * MS_PER_HOUR - 1);
    expect(sessions.userId(token)).toBe(userId);
    vi.setSystemTime(Date.now() + 1);
    expect(sessions.userId(token)).toBeNull();
  });

  it("gives new sign-ins the lifetime an admin set, and keeps earlier expiries", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const earlier = sessions.create(userId);
    const { sessionLifetimeHoursMin, sessionLifetimeHours, sessionLifetimeHoursMax } = settings.auth;
    const changed = sessionLifetimeHours === sessionLifetimeHoursMin ? sessionLifetimeHoursMax : sessionLifetimeHoursMin;

    server.save({ [LIFETIME]: changed });
    const later = sessions.create(userId);

    expect(earlier.expiresAt - Date.now()).toBe(sessionLifetimeHours * MS_PER_HOUR);
    expect(later.expiresAt - Date.now()).toBe(changed * MS_PER_HOUR);
  });

  it("signs a user out everywhere except the session it keeps", () => {
    const kept = sessions.create(userId).token;
    const other = sessions.create(userId).token;
    sessions.deleteForUser(userId, kept);
    expect(sessions.userId(kept)).toBe(userId);
    expect(sessions.userId(other)).toBeNull();
  });
});
