import { api } from "./api";
import { withPassword } from "./confirm-password";
import { field, h, submitForm } from "./dom";

/** What an import did, as the server reports it. */
interface ImportResult {
  added: number;
  skipped: number;
  credentialsAdded: number;
}

/** The settings section that exports and imports hosts. imported reloads the host list. */
export function transferSection(imported: () => Promise<void>): HTMLElement {
  return h("div", { class: "fields" }, exportForm(), importForm(imported));
}

/** Downloads the user's hosts and credentials as one file, encrypted with a passphrase. */
function exportForm(): HTMLFormElement {
  const passphrase = h("input", { type: "password", autocomplete: "new-password", required: true });
  const again = h("input", { type: "password", autocomplete: "new-password", required: true });
  return submitForm({
    content: h(
      "div",
      { class: "fields" },
      h("h3", {}, "Export hosts"),
      h(
        "p",
        { class: "note" },
        "The file holds your hosts and credentials, passwords and keys included, encrypted with this passphrase. You need it to import the file.",
      ),
      field("Passphrase", passphrase),
      field("Passphrase again", again),
    ),
    submitLabel: "Export",
    onSubmit: async () => {
      if (passphrase.value !== again.value) throw new Error("The passphrases don't match");
      // The file carries every saved secret, so the server may ask for the account password.
      const file = await withPassword("Export", (password) =>
        api("POST", "/api/hosts/export", { passphrase: passphrase.value, password }),
      );
      if (file === null) return;
      const day = new Date().toISOString().slice(0, 10);
      download(`paneshell-hosts-${day}.json`, JSON.stringify(file, null, 2));
      passphrase.value = "";
      again.value = "";
    },
  });
}

/** Adds the hosts and credentials of an export file. */
function importForm(imported: () => Promise<void>): HTMLFormElement {
  const picker = h("input", { type: "file", accept: ".json,application/json", required: true });
  const passphrase = h("input", { type: "password", autocomplete: "off", required: true });
  return submitForm({
    content: h(
      "div",
      { class: "fields" },
      h("h3", {}, "Import hosts"),
      h(
        "p",
        { class: "note" },
        "Hosts are added, never replaced. Hosts you already have are skipped. Credentials with a name you already use keep your own.",
      ),
      field("Export file", picker),
      field("Passphrase", passphrase),
    ),
    submitLabel: "Import",
    onSubmit: async () => {
      const chosen = picker.files?.[0];
      if (!chosen) throw new Error("Choose a file");
      const result = await api<ImportResult>("POST", "/api/hosts/import", {
        passphrase: passphrase.value,
        file: await chosen.text(),
      });
      picker.value = "";
      passphrase.value = "";
      await imported();
      alert(summary(result));
    },
  });
}

function summary(result: ImportResult): string {
  const lines = [`${count(result.added, "host")} added.`];
  if (result.skipped > 0) lines.push(`${count(result.skipped, "host")} skipped: you already have them.`);
  if (result.credentialsAdded > 0) lines.push(`${count(result.credentialsAdded, "credential")} added.`);
  return lines.join("\n");
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function download(name: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: "application/json" }));
  const link = h("a", { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  // The download has started; the browser no longer needs the blob.
  setTimeout(() => URL.revokeObjectURL(url));
}
