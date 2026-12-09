import { api } from "./api";
import { h } from "./dom";
import { HostList } from "./host-list";
import { showSettings } from "./settings";
import type { Me } from "./types";
import { Workspace } from "./workspace";

// Where this browser remembers whether the sidebar is collapsed.
const COLLAPSED_KEY = "paneshell.sidebar-collapsed";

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
  root.replaceChildren(h("div", { class: "app" }, sidebar, main));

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

  const workspace = new Workspace(main, me);
  void workspace.restore(me.layout);
  sidebar.append(
    expand,
    h("header", { class: "brand" }, me.title, h("span", { class: "version" }, me.version), collapse),
  );
  const hostList = new HostList(sidebar, me, (host, kind) => workspace.open(host, kind), signedIn);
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

/** Whether this browser last left the sidebar collapsed. Anything unreadable means no. */
function loadCollapsed(): boolean {
  try {
    return JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "false") === true;
  } catch {
    return false;
  }
}
