import { api, ApiError } from "./api";
import { field, h, messageOf, openModal } from "./dom";
import type { HostView, Me, PingResult } from "./types";

const MS_PER_SECOND = 1000;

// From this status up, an answer means the server couldn't do it this time; below, it never will.
const SERVER_TROUBLE = 500;

/**
 * The window that wakes a host. It pings the host as soon as it opens,
 * and keeps pinging until it closes, showing whether the host is alive.
 * Each ping is asked for the ping interval after the last one answered,
 * so no two are ever on the way.
 *
 * The server does the waking and the pinging, from its own network. The
 * MAC address starts as the host's saved one. Editing it changes only
 * what this window sends: the saved one changes in the host form.
 */
export class WakeWindow {
  private readonly dialog: HTMLDialogElement;
  private readonly status = h("p", { class: "wake-status", role: "status" }, "Checking…");
  private readonly mac: HTMLInputElement;
  private readonly wakeButton = h("button", { type: "submit", class: "primary" }, "Wake");
  private readonly result = h("p", { class: "note" });
  private readonly log = h("ol", { class: "ping-log" });
  private closed = false;
  /** Ends the wait before the next ping. */
  private stopWaiting: () => void = () => {};

  constructor(
    private readonly host: HostView,
    private readonly me: Me,
  ) {
    this.dialog = h("dialog", { class: "wake", "aria-label": `Wake ${host.name}` });
    this.mac = h("input", {
      value: host.mac ?? "",
      placeholder: "aa:bb:cc:dd:ee:ff",
      autocomplete: "off",
      spellcheck: "false",
    });
    this.dialog.addEventListener("close", () => {
      this.closed = true;
      this.stopWaiting();
    });
    openModal(
      this.dialog,
      h(
        "form",
        {
          onsubmit: (event: Event) => {
            event.preventDefault();
            void this.wake();
          },
        },
        h("h2", {}, `Wake ${host.name}`),
        this.status,
        h("p", { class: "note" }, `Pinging ${host.address} from ${me.title}.`),
        field("MAC address", this.mac),
        h(
          "p",
          { class: "note" },
          "A change here is used only for this wake. Edit the host to change its saved MAC address.",
        ),
        this.result,
        this.log,
        h(
          "div",
          { class: "actions" },
          h("span", { class: "spacer" }),
          h("button", { type: "button", onclick: () => this.dialog.close() }, "Close"),
          this.wakeButton,
        ),
      ),
    );
    void this.pingUntilClosed();
  }

  /**
   * Pings, one after another, until the window closes. A ping the server
   * refuses for good, as for a host that is gone or a sign-in that ended,
   * stops the pinging; trouble on the server's side only shows.
   */
  private async pingUntilClosed(): Promise<void> {
    while (!this.closed) {
      try {
        const { alive, ms } = await api<PingResult>("GET", `/api/hosts/${this.host.id}/ping`);
        if (this.closed) return;
        this.setStatus(alive ? "alive" : "off", alive ? "Alive" : "Off");
        this.logLine(alive ? (ms === null ? "reply" : `reply in ${ms} ms`) : "no reply", alive ? "alive" : "off");
      } catch (error) {
        if (this.closed) return;
        this.setStatus("stopped", messageOf(error));
        if (error instanceof ApiError && error.status < SERVER_TROUBLE) return;
        this.logLine(messageOf(error), "");
      }
      await this.wait(this.me.wakePingIntervalSeconds * MS_PER_SECOND);
    }
  }

  /** Waits so long, or until the window closes. */
  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.stopWaiting = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  private async wake(): Promise<void> {
    if (this.wakeButton.disabled) return;
    this.wakeButton.disabled = true;
    this.result.textContent = "Sending wake packets…";
    try {
      const { mac } = await api<{ mac: string }>("POST", `/api/hosts/${this.host.id}/wake`, {
        mac: this.mac.value,
      });
      this.result.textContent = `Wake packets sent to ${mac}. Watch for the host to come alive.`;
    } catch (error) {
      this.result.textContent = messageOf(error);
    } finally {
      this.wakeButton.disabled = false;
    }
  }

  /** A line at the top of the log, with the time. */
  private logLine(text: string, kind: string): void {
    this.log.prepend(h("li", { class: kind || null }, `${new Date().toLocaleTimeString()}  ${text}`));
  }

  private setStatus(kind: string, text: string): void {
    this.status.className = `wake-status ${kind}`;
    this.status.textContent = text;
  }
}
