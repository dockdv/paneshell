import { api } from "./api";

// Where this browser remembers the sessions still to end, per user.
const STORAGE_KEY = "paneshell.sessions-to-end";

/** A session whose pane the user closed, and the number of the page's hold on it, if it got one. */
interface ClosedPane {
  paneId: string;
  attachment: number | null;
}

/**
 * Ends the session of a pane the user closed. It is remembered until the
 * server answers, so a lost connection or a reload doesn't leave it running.
 */
export function endSession(userId: number, paneId: string, attachment: number | null): void {
  save(userId, [...load(userId), { paneId, attachment }]);
  void endClosedPanes(userId);
}

/** Ends every session remembered. One that fails stays, for the next try. */
export async function endClosedPanes(userId: number): Promise<void> {
  for (const { paneId, attachment } of load(userId)) {
    try {
      await api("DELETE", `/api/panes/${encodeURIComponent(paneId)}`, { attachment });
    } catch {
      continue;
    }
    // Read again, since another pane may have closed meanwhile.
    save(userId, load(userId).filter((pane) => pane.paneId !== paneId));
  }
}

function save(userId: number, panes: ClosedPane[]): void {
  localStorage.setItem(`${STORAGE_KEY}.${userId}`, JSON.stringify(panes));
}

/** Anything unreadable means none. */
function load(userId: number): ClosedPane[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(`${STORAGE_KEY}.${userId}`) ?? "[]");
    return Array.isArray(value) ? value.filter(isClosedPane) : [];
  } catch {
    return [];
  }
}

function isClosedPane(value: unknown): value is ClosedPane {
  const pane = value as Partial<ClosedPane> | null;
  return (
    !!pane &&
    typeof pane.paneId === "string" &&
    (pane.attachment === null || typeof pane.attachment === "number")
  );
}
