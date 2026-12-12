import { api } from "./api";
import { field, h, messageOf, showDialog } from "./dom";
import { methodFields } from "./method-fields";
import type { CredentialView, HostView, Me, PaneKind } from "./types";
import { WakeWindow } from "./wake";

// The TCP port range.
const MAX_PORT = 65535;

// Where this browser remembers the folded groups.
const FOLDED_KEY = "paneshell.folded-groups";

/**
 * The sidebar list of the user's hosts, with a search box and the add and
 * edit forms. Hosts without a group come first, then one foldable section
 * per group. Dragging a host moves it; the server keeps the order. The
 * search only hides hosts, so a drop still lands among the hidden ones.
 */
export class HostList {
  private hosts: HostView[] = [];
  private credentials: CredentialView[] = [];
  private readonly listEl = h("ul", { class: "hosts" });
  private readonly search = h("input", {
    type: "search",
    class: "host-search",
    placeholder: "Search hosts",
    "aria-label": "Search hosts",
    autocomplete: "off",
    spellcheck: "false",
  });
  private readonly foldAll = h("button", { type: "button", class: "icon fold-all" });
  private readonly folded = new Set<string>(loadFolded());
  private dragging: HostView | null = null;

  /**
   * foldGroups folds every group once the list first loads, as after
   * signing in. loaded gets the hosts each time they load.
   */
  constructor(
    container: HTMLElement,
    private readonly me: Me,
    private readonly open: (host: HostView, kind: PaneKind) => void,
    foldGroups: boolean,
    private readonly loaded: (hosts: HostView[]) => void,
  ) {
    // Folds every group while any is open, else unfolds them all. Like a
    // group header, it waits for the search to clear.
    this.foldAll.addEventListener("click", () => {
      if (!this.searching()) this.setAllFolded(!this.allFolded());
    });
    this.renderFoldAll();
    this.search.addEventListener("input", () => this.render());
    this.search.addEventListener("keydown", (event) => this.searchKey(event));
    // Dropping on the list's empty space moves a host out of its group.
    this.listEl.addEventListener("dragover", (event) => {
      if (this.dragging && event.target === this.listEl) event.preventDefault();
    });
    this.listEl.addEventListener("drop", (event) => {
      if (!this.dragging || event.target !== this.listEl) return;
      event.preventDefault();
      void this.moveToEnd(this.dragging, "");
    });
    container.append(
      h("div", { class: "search-row" }, this.search, this.foldAll),
      this.listEl,
      h(
        "div",
        { class: "host-actions" },
        h("button", { class: "add-host", onclick: () => this.edit(null) }, "+ Add host"),
      ),
    );
    void this.firstLoad(foldGroups);
  }

  private async firstLoad(foldGroups: boolean): Promise<void> {
    await this.refresh();
    if (foldGroups) this.setAllFolded(true);
  }

  async refresh(): Promise<void> {
    try {
      [this.hosts, this.credentials] = await Promise.all([
        api<HostView[]>("GET", "/api/hosts"),
        api<CredentialView[]>("GET", "/api/credentials"),
      ]);
      this.render();
      this.loaded(this.hosts);
    } catch (error) {
      this.listEl.replaceChildren(h("li", { class: "empty" }, messageOf(error)));
    }
  }

  private render(): void {
    this.renderFoldAll();
    if (this.hosts.length === 0) {
      this.listEl.replaceChildren(h("li", { class: "empty" }, "No hosts yet."));
      return;
    }
    const shown = this.matches();
    if (shown.length === 0) {
      this.listEl.replaceChildren(h("li", { class: "empty" }, "No matching hosts."));
      return;
    }
    // While searching, every group with a match is open.
    const searching = this.searching();
    // The server lists ungrouped hosts first, then each group in turn.
    const groups = new Map<string, HostView[]>();
    for (const host of shown) groups.set(host.group, [...(groups.get(host.group) ?? []), host]);
    this.listEl.replaceChildren(
      ...[...groups].flatMap(([group, hosts]) =>
        group === "" ? hosts.map((host) => this.hostItem(host)) : [this.groupItem(group, hosts, searching)],
      ),
    );
  }

  private matches(): HostView[] {
    return this.hosts.filter((host) => hostMatches(host, this.search.value));
  }

  private searching(): boolean {
    return this.search.value.trim() !== "";
  }

  /** The fold-all button shows what a click would do, and only when there are groups. */
  private renderFoldAll(): void {
    const unfold = this.allFolded();
    this.foldAll.hidden = this.groupNames().length === 0;
    this.foldAll.disabled = this.searching();
    this.foldAll.textContent = unfold ? "⊞" : "⊟";
    this.foldAll.title = unfold ? "Unfold all groups" : "Fold all groups";
  }

  /** Enter opens a terminal on the first match. Esc clears the search, then leaves it. */
  private searchKey(event: KeyboardEvent): void {
    if (event.key === "Enter") {
      const first = this.search.value.trim() === "" ? undefined : this.matches()[0];
      if (first) this.open(first, "terminal");
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (this.search.value === "") {
        this.search.blur();
      } else {
        this.search.value = "";
        this.render();
      }
    }
  }

  private groupItem(group: string, hosts: HostView[], searching: boolean): HTMLElement {
    const folded = !searching && this.folded.has(group);
    const header: HTMLElement = h(
      "button",
      {
        class: "group-name",
        "aria-expanded": String(!folded),
        title: searching
          ? "Drop a host here to move it to the end of this group."
          : "Fold or unfold. Drop a host here to move it to the end of this group.",
        // Folding waits for the search to clear, so the click has a visible effect.
        onclick: () => {
          if (!searching) this.toggle(group);
        },
        ondragover: (event: DragEvent) => this.dragOver(event, header, "drop-into"),
        ondrop: (event: DragEvent) => this.dropped(event, () => this.moveToEnd(this.dragging, group)),
      },
      `${folded ? "▸" : "▾"} ${group}`,
      h("span", { class: "count" }, String(hosts.length)),
    );
    return h(
      "li",
      { class: "group" },
      header,
      folded ? null : h("ul", {}, ...hosts.map((host) => this.hostItem(host))),
    );
  }

  private hostItem(host: HostView): HTMLElement {
    const item: HTMLElement = h(
      "li",
      {
        class: "host",
        draggable: "true",
        ondragstart: (event: DragEvent) => {
          this.dragging = host;
          event.dataTransfer?.setData("text/plain", host.name);
          if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
          item.classList.add("dragging");
        },
        ondragend: () => {
          this.dragging = null;
          item.classList.remove("dragging");
          this.clearMarks();
        },
        ondragover: (event: DragEvent) => {
          if (this.dragging?.id === host.id) return;
          this.dragOver(event, item, lowerHalf(event, item) ? "drop-after" : "drop-before");
        },
        ondrop: (event: DragEvent) =>
          this.dropped(event, () => this.moveNear(this.dragging, host, lowerHalf(event, item))),
      },
      // Some browsers won't start a drag on a button, so the grip is plain text.
      h("span", { class: "grip", title: "Drag to move" }, "⠿"),
      h(
        "button",
        {
          class: "host-name",
          title: `Open a terminal on ${host.username}@${host.address}:${host.port}`,
          onclick: () => this.open(host, "terminal"),
        },
        host.name,
      ),
      h("button", { class: "icon", title: "Open files", onclick: () => this.open(host, "files") }, "📁"),
      h("button", { class: "icon", title: "Wake or ping the host", onclick: () => new WakeWindow(host, this.me) }, "⏻"),
      h("button", { class: "icon", title: "Edit host", onclick: () => this.edit(host) }, "✎"),
    );
    return item;
  }

  /** Accepts a dragged host over target, and marks where it would land. */
  private dragOver(event: DragEvent, target: HTMLElement, mark: string): void {
    if (!this.dragging) return;
    event.preventDefault();
    event.stopPropagation();
    this.clearMarks();
    target.classList.add(mark);
  }

  private dropped(event: DragEvent, move: () => Promise<void>): void {
    if (!this.dragging) return;
    event.preventDefault();
    event.stopPropagation();
    this.clearMarks();
    void move();
  }

  private clearMarks(): void {
    for (const el of this.listEl.querySelectorAll(".drop-before, .drop-after, .drop-into")) {
      el.classList.remove("drop-before", "drop-after", "drop-into");
    }
  }

  /** Moves a host just before or after target, in target's group. */
  private async moveNear(moving: HostView | null, target: HostView, after: boolean): Promise<void> {
    if (!moving || moving.id === target.id) return;
    const others = this.membersOf(target.group).filter((host) => host.id !== moving.id);
    const index = others.findIndex((host) => host.id === target.id) + (after ? 1 : 0);
    await this.move(moving, target.group, index);
  }

  private async moveToEnd(moving: HostView | null, group: string): Promise<void> {
    if (!moving) return;
    await this.move(moving, group, this.membersOf(group).filter((host) => host.id !== moving.id).length);
  }

  private async move(moving: HostView, group: string, index: number): Promise<void> {
    try {
      await api("PUT", `/api/hosts/${moving.id}/move`, { group, index });
    } catch (error) {
      alert(messageOf(error));
    }
    await this.refresh();
  }

  private membersOf(group: string): HostView[] {
    return this.hosts.filter((host) => host.group === group);
  }

  private groupNames(): string[] {
    return [...new Set(this.hosts.map((host) => host.group))].filter((group) => group !== "");
  }

  private toggle(group: string): void {
    if (!this.folded.delete(group)) this.folded.add(group);
    this.saveFolded();
  }

  private allFolded(): boolean {
    return this.groupNames().every((group) => this.folded.has(group));
  }

  private setAllFolded(fold: boolean): void {
    for (const group of this.groupNames()) {
      if (fold) this.folded.add(group);
      else this.folded.delete(group);
    }
    this.saveFolded();
  }

  /** Remembers the folded groups in this browser, and shows them. */
  private saveFolded(): void {
    localStorage.setItem(FOLDED_KEY, JSON.stringify([...this.folded]));
    this.render();
  }

  /**
   * The host form. With host it edits that host. With source it adds a copy
   * of source: the server copies the saved secret and host key it keeps.
   * With neither it adds a new host.
   */
  private edit(host: HostView | null, source: HostView | null = null): void {
    const filled = host ?? source;
    const name = h("input", {
      value: source ? `${source.name} (copy)` : host?.name,
      required: true,
    });
    const address = h("input", { value: filled?.address, required: true, spellcheck: "false" });
    const port = h("input", {
      type: "number",
      min: 1,
      max: MAX_PORT,
      value: filled?.port,
      placeholder: String(this.me.defaultPort),
    });
    const username = h("input", { value: filled?.username, required: true, autocomplete: "off" });
    // Suggests the groups in use; any new name makes a new group.
    const groupChoices = h(
      "datalist",
      { id: "host-groups" },
      ...this.groupNames().map((group) => h("option", { value: group })),
    );
    const group = h("input", {
      value: filled?.group,
      list: "host-groups",
      placeholder: "None",
      autocomplete: "off",
    });
    const mac = h("input", {
      value: filled?.mac,
      placeholder: "Optional, for Wake-on-LAN",
      autocomplete: "off",
      spellcheck: "false",
    });
    // A saved credential, or the host's own method and secret below it.
    const credential = h(
      "select",
      {},
      h("option", { value: "" }, "None: this host's own sign-in"),
      ...this.credentials.map((saved) =>
        h("option", { value: saved.id, selected: saved.id === filled?.credentialId }, saved.name),
      ),
    );
    const savedUrl = filled && `/api/hosts/${filled.id}`;
    const own = methodFields(this.me.authMethods, this.me.keyTypes, filled?.authType ?? null, savedUrl);
    const showOwn = (): void => {
      own.element.hidden = credential.value !== "";
    };
    credential.addEventListener("change", showOwn);
    showOwn();

    const keyNote = h(
      "p",
      { class: "note" },
      source?.hostKey
        ? "The trusted host key is copied while the address and port stay the same."
        : host?.hostKey
          ? `Saved host key: ${host.hostKey}`
          : host
            ? "No saved host key yet."
            : null,
    );
    const extraButtons: Node[] = [];
    if (host) {
      extraButtons.push(
        h("button", { type: "button", class: "danger", onclick: () => void this.remove(host, dialog) }, "Delete"),
        h(
          "button",
          {
            type: "button",
            onclick: () => {
              dialog.close();
              this.edit(null, host);
            },
          },
          "Duplicate",
        ),
      );
      if (host.hostKey) {
        extraButtons.push(
          h("button", { type: "button", onclick: () => void this.forgetKey(host, keyNote) }, "Forget host key"),
        );
      }
    }

    const dialog = showDialog({
      fixedSize: true,
      title: host ? `Edit ${host.name}` : source ? `Copy ${source.name}` : "Add a host",
      content: h(
        "div",
        { class: "fields" },
        field("Name", name),
        field("Address", address),
        field("Port", port),
        field("Username", username),
        field("Group", group),
        groupChoices,
        field("MAC address", mac),
        this.credentials.length > 0 ? field("Credential", credential) : null,
        own.element,
        keyNote,
      ),
      extraButtons,
      onSubmit: async () => {
        const body = {
          name: name.value,
          address: address.value,
          port: port.value === "" ? undefined : Number(port.value),
          username: username.value,
          group: group.value,
          mac: mac.value,
          credentialId: credential.value === "" ? null : Number(credential.value),
          authType: own.authType(),
          secret: own.secret(),
          copyFrom: source?.id,
        };
        if (host) await api("PUT", `/api/hosts/${host.id}`, body);
        else await api("POST", "/api/hosts", body);
        await this.refresh();
      },
    });
  }

  private async remove(host: HostView, dialog: HTMLDialogElement): Promise<void> {
    if (!confirm(`Delete ${host.name}?`)) return;
    try {
      await api("DELETE", `/api/hosts/${host.id}`);
      dialog.close();
      await this.refresh();
    } catch (error) {
      alert(messageOf(error));
    }
  }

  private async forgetKey(host: HostView, note: HTMLElement): Promise<void> {
    try {
      await api("DELETE", `/api/hosts/${host.id}/hostkey`);
      note.textContent = "Host key forgotten. You'll be asked to check it on the next connection.";
      await this.refresh();
    } catch (error) {
      alert(messageOf(error));
    }
  }
}

/**
 * Whether a host matches a search: every word must appear in its name,
 * address, username or group, ignoring case. An empty search matches all.
 */
export function hostMatches(host: HostView, query: string): boolean {
  // One field per line, so no word matches across two fields.
  const text = [host.name, host.address, host.username, host.group].join("\n").toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "")
    .every((word) => text.includes(word));
}

/** Whether the pointer is over the lower half of el: a drop there lands after it. */
function lowerHalf(event: DragEvent, el: HTMLElement): boolean {
  const box = el.getBoundingClientRect();
  return event.clientY > box.top + box.height / 2;
}

/** The folded groups this browser remembers. Anything unreadable means none. */
function loadFolded(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
  } catch {
    return [];
  }
}
