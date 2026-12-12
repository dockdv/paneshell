import { api } from "./api";
import { endClosedPanes } from "./closed-panes";
import { h } from "./dom";
import { HostList } from "./host-list";
import { showSettings } from "./settings";
import type { Me } from "./types";
import { Workspace } from "./workspace";

// Where this browser remembers whether the sidebar is collapsed, and its width.
const COLLAPSED_KEY = "paneshell.sidebar-collapsed";
const WIDTH_KEY = "paneshell.sidebar-width";

/**
 * The signed-in app: hosts and account on the left, tabs on the right.
 * signedIn says the user has just come through the sign-in form: then the
 * sidebar starts expanded with every host group folded. Otherwise both are
 * as this browser last left them.
 */
export function startApp(root: HTMLElement, me: Me, signedIn: boolean): void {
  document.title = me.title;
  const sidebar = h("aside", { class: "sidebar" });
  const main = h("main", { class: "workspace" });
  root.replaceChildren(h("div", { class: "app" }, sidebar, sidebarEdge(sidebar, me), main));

  const collapse = h("button", { class: "icon collapse", title: "Collapse the sidebar" }, "«");
  const expand = h("button", { class: "icon sidebar-expand", title: "Expand the sidebar" }, "»");
  const setCollapsed = (collapsed: boolean): void => {
    sidebar.classList.toggle("collapsed", collapsed);
    collapse.setAttribute("aria-expanded", String(!collapsed));
    expand.setAttribute("aria-expanded", String(!collapsed));
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify(collapsed));
  };
  collapse.addEventListener("click", () => setCollapsed(true));
  expand.addEventListener("click", () => setCollapsed(false));
  setCollapsed(!signedIn && loadCollapsed());

  // Panes closed while the server couldn't be reached.
  void endClosedPanes(me.user.id);
  window.addEventListener("online", () => void endClosedPanes(me.user.id));

  const workspace = new Workspace(main, me, () => void hostList.refresh());
  void workspace.restore(me.layout);
  sidebar.append(
    expand,
    h("header", { class: "brand" }, me.title, h("span", { class: "version" }, me.version), collapse),
  );
  const hostList = new HostList(
    sidebar,
    me,
    (host, kind) => workspace.open(host, kind),
    signedIn,
    (hosts) => workspace.hostsChanged(hosts),
  );
  sidebar.append(
    h(
      "footer",
      { class: "account" },
      h("span", { class: "who" }, `Signed in as ${me.user.username}`),
      h(
        "button",
        { onclick: () => showSettings(me, () => hostList.refresh(), () => workspace.terminalChanged()) },
        "⚙ Settings",
      ),
      h(
        "button",
        {
          // The panes keep running on the server, to come back on signing in again.
          onclick: async () => {
            await api("POST", "/api/logout");
            location.reload();
          },
        },
        "Sign out",
      ),
    ),
  );
}

/**
 * The bar on the sidebar's right edge. Dragging it sets the sidebar's
 * width within the limits, and this browser keeps the width once it is
 * let go. A double-click puts back the default width.
 */
function sidebarEdge(sidebar: HTMLElement, me: Me): HTMLElement {
  const { sidebarWidth, sidebarWidthMin, sidebarWidthMax } = me.ui;
  const edge = h("div", {
    class: "sidebar-edge",
    role: "separator",
    "aria-orientation": "vertical",
    "aria-valuemin": sidebarWidthMin,
    "aria-valuemax": sidebarWidthMax,
    title: "Drag to resize the sidebar. Double-click for the default width.",
  });
  const setWidth = (width: number): void => {
    sidebar.style.setProperty("--sidebar-width", `${width}px`);
    edge.setAttribute("aria-valuenow", String(width));
  };
  setWidth(loadWidth(me));

  edge.addEventListener("pointerdown", (down: PointerEvent) => {
    down.preventDefault();
    edge.setPointerCapture(down.pointerId);
    const move = (event: PointerEvent): void => {
      const width = Math.round(event.clientX - sidebar.getBoundingClientRect().left);
      setWidth(Math.min(sidebarWidthMax, Math.max(sidebarWidthMin, width)));
    };
    const up = (): void => {
      edge.removeEventListener("pointermove", move);
      edge.removeEventListener("pointerup", up);
      localStorage.setItem(WIDTH_KEY, edge.getAttribute("aria-valuenow") ?? "");
    };
    edge.addEventListener("pointermove", move);
    edge.addEventListener("pointerup", up);
  });
  edge.addEventListener("dblclick", () => {
    setWidth(sidebarWidth);
    localStorage.removeItem(WIDTH_KEY);
  });
  return edge;
}

/** The sidebar width this browser last left. Anything unreadable or out of the limits means the default. */
function loadWidth(me: Me): number {
  const { sidebarWidth, sidebarWidthMin, sidebarWidthMax } = me.ui;
  const saved = Number(localStorage.getItem(WIDTH_KEY) ?? Number.NaN);
  return Number.isInteger(saved) && saved >= sidebarWidthMin && saved <= sidebarWidthMax ? saved : sidebarWidth;
}

/** Whether this browser last left the sidebar collapsed. Anything unreadable means no. */
function loadCollapsed(): boolean {
  try {
    return JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "false") === true;
  } catch {
    return false;
  }
}
