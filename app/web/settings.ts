import { credentialsSection } from "./credentials";
import { h, openModal } from "./dom";
import { transferSection } from "./host-transfer";
import { serverSection } from "./server-settings";
import { terminalSection } from "./terminal-settings";
import type { Me } from "./types";
import { accountSection, usersSection } from "./users";

/** One page of the settings window: its name in the list, and how to build it. */
interface SettingsSection {
  label: string;
  build: () => HTMLElement;
}

/**
 * The settings window: a list of sections on the left, the chosen one on
 * the right under a title row. The window has a fixed size, so a long
 * section scrolls. Choosing a section builds it afresh, so it shows what
 * another section changed. hostsChanged reloads the host list;
 * terminalChanged applies the user's terminal font and size to the open
 * terminals.
 */
export function showSettings(me: Me, hostsChanged: () => Promise<void>, terminalChanged: () => void): void {
  const sections: SettingsSection[] = [
    { label: "Account", build: () => accountSection(me) },
    { label: "Terminal", build: () => terminalSection(me, terminalChanged) },
    { label: "Credentials", build: () => credentialsSection(me, hostsChanged) },
    { label: "Import & export", build: () => transferSection(hostsChanged) },
  ];
  if (me.user.isAdmin) {
    sections.push({ label: "Users", build: () => usersSection(me) }, { label: "Server", build: () => serverSection() });
  }

  const title = h("h2");
  const panel = h("section", { class: "settings-panel", role: "tabpanel" });
  const tabs = sections.map((section, index) =>
    h("button", { type: "button", role: "tab", onclick: () => show(index) }, section.label),
  );
  const show = (chosen: number): void => {
    tabs.forEach((tab, index) => tab.setAttribute("aria-selected", String(index === chosen)));
    title.textContent = sections[chosen].label;
    panel.replaceChildren(sections[chosen].build());
    panel.scrollTop = 0;
  };

  const dialog = h("dialog", { class: "settings" });
  show(0);
  openModal(
    dialog,
    h(
      "div",
      { class: "settings-body" },
      h("nav", { class: "settings-nav", role: "tablist", "aria-label": "Settings" }, ...tabs),
      h(
        "div",
        { class: "settings-main" },
        h(
          "header",
          { class: "settings-head" },
          title,
          h("button", { type: "button", class: "icon", title: "Close", onclick: () => dialog.close() }, "✕"),
        ),
        panel,
      ),
    ),
  );
}
