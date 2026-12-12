import { api } from "./api";
import { h } from "./dom";
import { EmptyPane, FilesPane, TerminalPane, type Pane, type PaneOwner } from "./panes";
import type { HostView, Me, PaneKind, PaneState } from "./types";

type PaneClass = new (owner: PaneOwner, target: HostView, me: Me, saved?: PaneState | null) => Pane;

/** The pane class for each kind the sidebar can open. */
const PANE_KINDS: Record<PaneKind, PaneClass> = {
  terminal: TerminalPane,
  files: FilesPane,
};

type Direction = "row" | "column";

/** One box of a saved tab: a pane, or a split holding two boxes. flex is its size in the split. */
type LayoutNode =
  | { flex: string; pane: PaneState }
  | { flex: string; split: Direction; first: LayoutNode; second: LayoutNode };

/** What the server keeps for the user: every tab, and which one is in front. */
interface Layout {
  tabs: LayoutNode[];
  active: number;
}

interface Tab {
  body: HTMLElement;
  button: HTMLElement;
  label: HTMLElement;
  panes: Set<Pane>;
}

// The type a dragged tab carries. It isn't text, so no input or terminal takes the drop.
const TAB_DRAG_TYPE = "application/x-paneshell-tab";

/**
 * Tabs, each holding panes that split into rows and columns. The layout
 * lives in the DOM itself: a split is a box holding two children and a
 * divider, and closing a pane lets its sibling take the box's place.
 * Dragging a tab along the tab bar moves it.
 *
 * Every change is saved on the server, so a reload, another computer or
 * signing in again gets the same tabs back, attached to the same sessions.
 */
export class Workspace implements PaneOwner {
  private readonly tabBar = h("div", { class: "tab-bar" });
  private readonly stage = h("div", { class: "stage" });
  private readonly welcome = h("p", { class: "hint" }, "Pick a host in the sidebar to open a terminal or its files.");
  private readonly tabs: Tab[] = [];
  private active: Tab | null = null;
  private focused: Pane | null = null;
  private dragging: Tab | null = null;
  /** True while the saved tabs are rebuilt, which is no change to save. */
  private restoring = false;
  private saving = false;
  private saveAgain = false;

  /** onHostsEdited loads the hosts again after a pane saved a change to one. */
  constructor(
    container: HTMLElement,
    private readonly me: Me,
    private readonly onHostsEdited: () => void,
  ) {
    container.append(this.tabBar, this.stage);
    this.stage.append(this.welcome);
    this.tabBar.addEventListener("dragover", (event) => {
      if (!this.dragging) return;
      event.preventDefault();
      this.markDrop(this.tabAfter(event.clientX));
    });
    this.tabBar.addEventListener("dragleave", (event) => {
      if (!this.tabBar.contains(event.relatedTarget as Node | null)) this.clearMarks();
    });
    this.tabBar.addEventListener("drop", (event) => {
      if (!this.dragging) return;
      event.preventDefault();
      this.clearMarks();
      this.moveTab(this.dragging, this.tabAfter(event.clientX));
    });
  }

  /**
   * Rebuilds the tabs saved last time. A pane whose host is gone comes back
   * empty. Each tab is in front while its panes mount, so terminals fit
   * their real size before they attach.
   */
  async restore(saved: unknown): Promise<void> {
    if (!isLayout(saved) || saved.tabs.length === 0) return;
    let hosts: HostView[];
    try {
      hosts = await api<HostView[]>("GET", "/api/hosts");
    } catch {
      return;
    }
    this.restoring = true;
    try {
      for (const node of saved.tabs) {
        const panes: Pane[] = [];
        const root = this.build(node, hosts, panes);
        this.addTab(root, panes);
      }
      const front = this.tabs[saved.active] ?? this.tabs.at(-1);
      if (front) this.activate(front);
    } finally {
      this.restoring = false;
    }
  }

  /** Tells every open pane that the user's terminal font or size changed. */
  hostsEdited(): void {
    this.onHostsEdited();
  }

  /** The user's hosts, as just loaded, for the panes that show them. */
  hostsChanged(hosts: HostView[]): void {
    for (const tab of this.tabs) for (const pane of tab.panes) pane.hostsChanged(hosts);
  }

  terminalChanged(): void {
    for (const tab of this.tabs) for (const pane of tab.panes) pane.terminalChanged();
  }

  /** Opens a host in the focused empty pane, or else in a new tab. */
  open(target: HostView, kind: PaneKind): void {
    const pane = new PANE_KINDS[kind](this, target, this.me);
    const current = this.focused;
    if (current?.replaceable && this.active?.panes.has(current)) this.replace(current, pane);
    else this.addTab(pane.el, [pane]);
    this.save();
  }

  split(pane: Pane, direction: Direction): void {
    const tab = this.tabOf(pane);
    const empty = new EmptyPane(this);
    const box = h("div", { class: `split ${direction}` });
    // The box takes the pane's place, and its size within a parent split.
    box.style.flex = pane.el.style.flex;
    pane.el.style.flex = "";
    pane.el.replaceWith(box);
    box.append(pane.el, this.divider(box, direction), empty.el);
    this.adopt(tab, empty);
    this.save();
  }

  close(pane: Pane): void {
    const tab = this.tabOf(pane);
    tab.panes.delete(pane);
    pane.dispose();
    const parent = pane.el.parentElement;
    pane.el.remove();
    if (parent?.classList.contains("split")) {
      const survivor = [...parent.children].find(
        (child) => !child.classList.contains("divider"),
      ) as HTMLElement | undefined;
      if (survivor) {
        survivor.style.flex = parent.style.flex;
        parent.replaceWith(survivor);
      }
    }
    if (this.focused === pane) this.focused = null;
    if (tab.panes.size === 0) this.closeTab(tab);
    else if (!this.focused) this.focus([...tab.panes][0]);
    this.save();
  }

  focus(pane: Pane): void {
    if (this.focused === pane) return;
    this.focused?.setFocused(false);
    this.focused = pane;
    pane.setFocused(true);
    this.tabOf(pane).label.textContent = pane.title;
  }

  changed(_pane: Pane): void {
    this.save();
  }

  /** A tab around root, which holds the given panes. They mount once the tab is in front. */
  private addTab(root: HTMLElement, panes: Pane[]): void {
    const label = h("span", {}, panes[0]?.title ?? "");
    const tab: Tab = {
      body: h("div", { class: "tab-body" }),
      button: h("div", { class: "tab", draggable: "true" }),
      label,
      panes: new Set(),
    };
    tab.button.append(
      label,
      h(
        "button",
        {
          class: "icon",
          title: "Close tab",
          onclick: (event: Event) => {
            event.stopPropagation();
            this.closeTab(tab);
            this.save();
          },
        },
        "✕",
      ),
    );
    tab.button.addEventListener("click", () => {
      this.activate(tab);
      this.save();
    });
    tab.button.addEventListener("dragstart", (event) => {
      this.dragging = tab;
      // Some browsers start no drag without data.
      event.dataTransfer?.setData(TAB_DRAG_TYPE, "tab");
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
      tab.button.classList.add("dragging");
    });
    tab.button.addEventListener("dragend", () => {
      this.dragging = null;
      tab.button.classList.remove("dragging");
      this.clearMarks();
    });
    tab.body.append(root);
    this.tabs.push(tab);
    this.tabBar.append(tab.button);
    this.welcome.remove();
    this.stage.append(tab.body);
    this.activate(tab);
    for (const pane of panes) this.adopt(tab, pane);
  }

  private adopt(tab: Tab, pane: Pane): void {
    tab.panes.add(pane);
    pane.mount();
    this.focus(pane);
  }

  private replace(old: Pane, pane: Pane): void {
    const tab = this.tabOf(old);
    pane.el.style.flex = old.el.style.flex;
    old.el.replaceWith(pane.el);
    tab.panes.delete(old);
    old.dispose();
    if (this.focused === old) this.focused = null;
    this.adopt(tab, pane);
  }

  private activate(tab: Tab): void {
    this.active = tab;
    for (const other of this.tabs) {
      other.body.hidden = other !== tab;
      other.button.classList.toggle("active", other === tab);
    }
    const first = [...tab.panes][0];
    if (first && !(this.focused && tab.panes.has(this.focused))) this.focus(first);
  }

  /** The tab that a drop at x lands before, or null for the end. The dragged tab doesn't count. */
  private tabAfter(x: number): Tab | null {
    const after = this.tabs.find((tab) => {
      const box = tab.button.getBoundingClientRect();
      return tab !== this.dragging && x < box.left + box.width / 2;
    });
    return after ?? null;
  }

  /** Marks where the dragged tab would land. */
  private markDrop(before: Tab | null): void {
    this.clearMarks();
    if (before) before.button.classList.add("drop-before");
    else this.tabs.at(-1)?.button.classList.add("drop-after");
  }

  private clearMarks(): void {
    for (const tab of this.tabs) tab.button.classList.remove("drop-before", "drop-after");
  }

  /** Moves a tab just before another one, or to the end. Its panes stay where they are. */
  private moveTab(tab: Tab, before: Tab | null): void {
    this.tabs.splice(this.tabs.indexOf(tab), 1);
    this.tabs.splice(before ? this.tabs.indexOf(before) : this.tabs.length, 0, tab);
    this.tabBar.insertBefore(tab.button, before?.button ?? null);
    this.save();
  }

  private closeTab(tab: Tab): void {
    // A removed tab gets no dragend.
    if (this.dragging === tab) this.dragging = null;
    for (const pane of tab.panes) pane.dispose();
    if (this.focused && tab.panes.has(this.focused)) this.focused = null;
    tab.panes.clear();
    tab.body.remove();
    tab.button.remove();
    this.tabs.splice(this.tabs.indexOf(tab), 1);
    if (this.active !== tab) return;
    const next = this.tabs.at(-1);
    if (next) {
      this.activate(next);
    } else {
      this.active = null;
      this.stage.append(this.welcome);
    }
  }

  private tabOf(pane: Pane): Tab {
    const tab = this.tabs.find((candidate) => candidate.panes.has(pane));
    if (!tab) throw new Error("The pane is not in a tab");
    return tab;
  }

  /** The boxes of a saved node, with its panes added to panes. */
  private build(node: LayoutNode, hosts: HostView[], panes: Pane[]): HTMLElement {
    if ("split" in node) {
      const box = h("div", { class: `split ${node.split}` });
      box.append(
        this.build(node.first, hosts, panes),
        this.divider(box, node.split),
        this.build(node.second, hosts, panes),
      );
      box.style.flex = node.flex;
      return box;
    }
    const host = hosts.find((candidate) => candidate.id === node.pane.hostId);
    const kind = Object.hasOwn(PANE_KINDS, node.pane.kind) ? PANE_KINDS[node.pane.kind as PaneKind] : undefined;
    const pane = kind && host ? new kind(this, host, this.me, node.pane) : new EmptyPane(this);
    pane.el.style.flex = node.flex;
    panes.push(pane);
    return pane.el;
  }

  /** What to save for a box: the pane in it, or its split. */
  private describe(el: HTMLElement): LayoutNode {
    if (el.classList.contains("split")) {
      const [first, , second] = [...el.children] as HTMLElement[];
      const split: Direction = el.classList.contains("row") ? "row" : "column";
      return { flex: el.style.flex, split, first: this.describe(first), second: this.describe(second) };
    }
    const pane = this.tabs.flatMap((tab) => [...tab.panes]).find((candidate) => candidate.el === el);
    return { flex: el.style.flex, pane: pane ? pane.state : { kind: "empty" } };
  }

  private layout(): Layout {
    return {
      tabs: this.tabs.map((tab) => this.describe(tab.body.firstElementChild as HTMLElement)),
      active: this.active ? this.tabs.indexOf(this.active) : 0,
    };
  }

  /**
   * Saves the layout once the current change is done. Saves run one at a
   * time, and changes made meanwhile go in one more save. A failed save is
   * left for the next change.
   */
  private save(): void {
    if (this.restoring) return;
    this.saveAgain = true;
    if (this.saving) return;
    this.saving = true;
    void (async () => {
      while (this.saveAgain) {
        this.saveAgain = false;
        await Promise.resolve();
        try {
          await api("PUT", "/api/me/layout", { layout: this.layout() });
        } catch {
          // The next change saves again.
        }
      }
      this.saving = false;
    })();
  }

  /** The draggable bar between the two halves of a split. The new size is saved when it is let go. */
  private divider(box: HTMLElement, direction: Direction): HTMLElement {
    const bar = h("div", { class: "divider" });
    bar.addEventListener("pointerdown", (down: PointerEvent) => {
      down.preventDefault();
      bar.setPointerCapture(down.pointerId);
      const first = bar.previousElementSibling as HTMLElement;
      const move = (event: PointerEvent): void => {
        const rect = box.getBoundingClientRect();
        const ratio =
          direction === "row"
            ? (event.clientX - rect.left) / rect.width
            : (event.clientY - rect.top) / rect.height;
        // Keep both halves usable.
        const percent = Math.min(90, Math.max(10, ratio * 100));
        first.style.flex = `0 0 ${percent}%`;
      };
      const up = (): void => {
        bar.removeEventListener("pointermove", move);
        bar.removeEventListener("pointerup", up);
        this.save();
      };
      bar.addEventListener("pointermove", move);
      bar.addEventListener("pointerup", up);
    });
    return bar;
  }
}

/** Whether a saved value is a layout this code can rebuild. Anything else starts empty. */
function isLayout(value: unknown): value is Layout {
  if (!value || typeof value !== "object") return false;
  const layout = value as Record<string, unknown>;
  return Array.isArray(layout.tabs) && Number.isInteger(layout.active) && layout.tabs.every(isNode);
}

function isNode(value: unknown): value is LayoutNode {
  if (!value || typeof value !== "object") return false;
  const node = value as Record<string, unknown>;
  if (typeof node.flex !== "string") return false;
  if (node.split === "row" || node.split === "column") return isNode(node.first) && isNode(node.second);
  const pane = node.pane as Record<string, unknown> | null | undefined;
  return !!pane && typeof pane === "object" && typeof pane.kind === "string";
}
