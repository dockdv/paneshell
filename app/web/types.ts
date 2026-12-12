export type PaneKind = "terminal" | "files";

export interface User {
  id: number;
  username: string;
  isAdmin: boolean;
}

export interface AuthField {
  name: string;
  label: string;
  input: "password" | "textarea";
  required: boolean;
  hint?: string;
  /** For an optional value, the required field it belongs to. */
  goesWith?: string;
  /** For a private key: the field that holds its passphrase. */
  keyPair?: { passphrase: string };
}

/** A new key from the server, in the OpenSSH formats. */
export interface KeyPair {
  privateKey: string;
  publicKey: string;
}

/** One sign-in question from the server. echo is false for secrets. */
export interface SecretPrompt {
  prompt: string;
  echo: boolean;
}

export interface AuthMethodInfo {
  type: string;
  label: string;
  fields: AuthField[];
}

/**
 * A font a user may pick for terminals: its name in the list, and its CSS
 * font stack. A font the app bundles names the stylesheets that load it.
 */
export interface TerminalFont {
  label: string;
  family: string;
  stylesheets?: string[];
}

/** The user's terminal font, by label, and font size in pixels. */
export interface TerminalChoice {
  font: string;
  fontSize: number;
}

/** What GET /api/panes/:id/mac found: the MAC address, the network card, the lookup that found it, and the IP address asked about. */
export interface FoundMac {
  mac: string;
  card: string;
  lookup: string;
  address: string;
}

/** What GET /api/me returns: the user plus the settings the browser needs. */
export interface Me {
  user: User;
  /** The release version; empty when the build has none. */
  version: string;
  /** The name to show in the header and the browser tab. */
  title: string;
  /** The sidebar's default width and the limits a drag keeps to, in CSS pixels. */
  ui: { sidebarWidth: number; sidebarWidthMin: number; sidebarWidthMax: number };
  /** The tabs and panes saved last time, as the workspace wrote them, or null. */
  layout: unknown;
  /** The user's own font and size, with the fonts and size limits on offer. */
  terminal: TerminalChoice & {
    scrollback: number;
    fontSizeMin: number;
    fontSizeMax: number;
    fonts: TerminalFont[];
  };
  defaultPort: number;
  maxUploadBytes: number;
  authMethods: AuthMethodInfo[];
  /** The key types a new key may have, by label. The first is the default. */
  keyTypes: string[];
  /** How long the wake window waits after one ping before the next. */
  wakePingIntervalSeconds: number;
}

/** A setting an admin changes for everyone, as GET /api/server-settings lists it. */
export interface ServerSettingView {
  path: string;
  label: string;
  unit: string;
  /** When a change takes effect. */
  note: string;
  value: number;
  default: number;
  min: number;
  max: number;
}

/** What the layout saves for one pane, so it can come back after the page goes away. */
export interface PaneState {
  kind: PaneKind | "empty";
  hostId?: number;
  /** The server session to attach to again. */
  paneId?: string | null;
  /** A files pane's folder. */
  path?: string;
}

export interface HostView {
  id: number;
  name: string;
  address: string;
  port: number;
  username: string;
  /** The host's own sign-in method; empty when it uses a credential. */
  authType: string;
  credentialId: number | null;
  hostKey: string | null;
  /** The sidebar group; empty for none. */
  group: string;
  /** The MAC address that wakes the host, as aa:bb:cc:dd:ee:ff; null for none. */
  mac: string | null;
}

/** A saved credential, without its secret. */
export interface CredentialView {
  id: number;
  name: string;
  authType: string;
  /** The names of the hosts that sign in with it. */
  hosts: string[];
}

export interface FileEntry {
  name: string;
  dir: boolean;
  link: boolean;
  size: number;
  mtime: number;
}

/** One ping from the wake window: whether the host replied, and in how many milliseconds when known. */
export interface PingResult {
  alive: boolean;
  ms: number | null;
}
