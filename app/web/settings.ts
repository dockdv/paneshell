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
 * the right. Every section is built when the window opens, and they lie
 * on top of each other with only the chosen one shown. So the window
 * takes the height of the tallest, and keeps it while switching.
 * Choosing a section builds it afresh, so it shows what another section
 * changed. hostsChanged reloads the host list; terminalChanged applies the
 * user's terminal font and size to the open terminals.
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

  const panels = sections.map(() => h("section", { class: "settings-panel", role: "tabpanel" }));
  const tabs = sections.map((section, index) =>
    h(
      "button",
      {
        type: "button",
        role: "tab",
        onclick: () => {
          fill(index);
          show(index);
        },
      },
      section.label,
    ),
  );
  const fill = (index: number): void => {
    panels[index].replaceChildren(h("h2", {}, sections[index].label), sections[index].build());
  };
  // A hidden section keeps its space, but can't be seen, clicked or focused.
  const show = (chosen: number): void => {
    tabs.forEach((tab, index) => tab.setAttribute("aria-selected", String(index === chosen)));
    panels.forEach((panel, index) => {
      panel.classList.toggle("chosen", index === chosen);
      panel.inert = index !== chosen;
    });
  };

  const dialog = h("dialog", { class: "settings" });
  openModal(
    dialog,
    h(
      "div",
      { class: "settings-body" },
      h("nav", { class: "settings-nav", role: "tablist", "aria-label": "Settings" }, ...tabs),
      h("div", { class: "settings-stack" }, ...panels),
      h("button", { type: "button", class: "settings-close icon", title: "Close", onclick: () => dialog.close() }, "✕"),
    ),
  );
  sections.forEach((_, index) => fill(index));
  show(0);
}
