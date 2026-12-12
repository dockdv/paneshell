import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServerSettings } from "../server/server-settings.js";
import { SessionStore } from "../server/sessions.js";
import { UserService } from "../server/users.js";
import { memoryDb, settings, validPassword } from "./helpers.js";

const MS_PER_HOUR = 3_600_000;
const MS_PER_MINUTE = 60_000;

const LIFETIME = "auth.sessionLifetimeHours";
const CONFIRM_WINDOW = "auth.secretConfirmMinutes";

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

  describe("the window for showing saved secrets", () => {
    it("is closed for a new sign-in, and for unknown and missing tokens", () => {
      expect(sessions.isConfirmed(sessions.create(userId).token)).toBe(false);
      expect(sessions.isConfirmed("not-a-token")).toBe(false);
      expect(sessions.isConfirmed(undefined)).toBe(false);
    });

    it("opens only for the sign-in confirmed", () => {
      const { token } = sessions.create(userId);
      const other = sessions.create(userId).token;
      sessions.confirm(token);
      expect(sessions.isConfirmed(token)).toBe(true);
      expect(sessions.isConfirmed(other)).toBe(false);
    });

    it("closes after the configured minutes, counted from confirming", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { token } = sessions.create(userId);
      sessions.confirm(token);
      vi.setSystemTime(Date.now() + settings.auth.secretConfirmMinutes * MS_PER_MINUTE - 1);
      expect(sessions.isConfirmed(token)).toBe(true);
      vi.setSystemTime(Date.now() + 1);
      expect(sessions.isConfirmed(token)).toBe(false);
    });

    it("uses the length an admin set, from the next confirmation", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { secretConfirmMinutesMin, secretConfirmMinutes, secretConfirmMinutesMax } = settings.auth;
      const changed = secretConfirmMinutes === secretConfirmMinutesMin ? secretConfirmMinutesMax : secretConfirmMinutesMin;
      const { token } = sessions.create(userId);

      server.save({ [CONFIRM_WINDOW]: changed });
      sessions.confirm(token);

      vi.setSystemTime(Date.now() + changed * MS_PER_MINUTE - 1);
      expect(sessions.isConfirmed(token)).toBe(true);
      vi.setSystemTime(Date.now() + 1);
      expect(sessions.isConfirmed(token)).toBe(false);
    });

    it("ends with the sign-in", () => {
      const { token } = sessions.create(userId);
      sessions.confirm(token);
      sessions.delete(token);
      expect(sessions.isConfirmed(token)).toBe(false);
    });
  });

  it("signs a user out everywhere except the session it keeps", () => {
    const kept = sessions.create(userId).token;
    const other = sessions.create(userId).token;
    sessions.deleteForUser(userId, kept);
    expect(sessions.userId(kept)).toBe(userId);
    expect(sessions.userId(other)).toBeNull();
  });

  describe("telling the watcher of a sign-in", () => {
    const watched = (token: string) => {
      const ended = vi.fn();
      return { ended, stop: sessions.watch(userId, token, ended) };
    };

    it("when its own token is deleted, and not for another's", () => {
      const token = sessions.create(userId).token;
      const other = watched(sessions.create(userId).token);
      const own = watched(token);
      sessions.delete(token);
      expect(own.ended).toHaveBeenCalledOnce();
      expect(other.ended).not.toHaveBeenCalled();
    });

    it("when the user is signed out everywhere, except for the sign-in kept", () => {
      const keptToken = sessions.create(userId).token;
      const kept = watched(keptToken);
      const other = watched(sessions.create(userId).token);
      sessions.deleteForUser(userId, keptToken);
      expect(kept.ended).not.toHaveBeenCalled();
      expect(other.ended).toHaveBeenCalledOnce();
      sessions.deleteForUser(userId);
      expect(kept.ended).toHaveBeenCalled();
    });

    it("not when another user is signed out", () => {
      const { ended } = watched(sessions.create(userId).token);
      sessions.deleteForUser(userId + 1);
      expect(ended).not.toHaveBeenCalled();
    });

    it("not once it stopped watching", () => {
      const token = sessions.create(userId).token;
      const { ended, stop } = watched(token);
      stop();
      sessions.delete(token);
      expect(ended).not.toHaveBeenCalled();
    });
  });
});
