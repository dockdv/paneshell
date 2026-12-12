# Changelog

User-facing changes in each version, newest first.

## v1.0.1 — 2026-12-11

### Before you upgrade

This version adds new settings:

- `server.requestTimeoutSeconds` and `sftp.uploadIdleSeconds`;
- the `wakeOnLan` block, for waking hosts.

If you mount your own `settings.json`, add them all to it. The server won't start without them. The `settings.json` that ships with the image already has them.

### New

- **See a saved password, key or passphrase.** Press the eye (👁) next to it in the host or credential form. It asks for your own Paneshell password first.
- **Remove a saved passphrase** with the ✕ next to it. The key stays, so you don't need to paste it again.
- **Wake a host with Wake-on-LAN.** Give the host a MAC address in its form, then press its ⏻ button. The window pings the host until it is awake. In Docker, this needs `network_mode: host`. See "Waking hosts" in the README.

### Fixed

- Signing out, or changing a password, now closes the shells that sign-in had open.
- A host key you trusted is no longer asked about again during a session.
- Uploads go to the folder you picked them in, even if you open another folder meanwhile.
- Long uploads are no longer cut off, and a failed upload says why.
- Closing a pane whose connection was lost now ends its shell.
- Very heavy output no longer ends a terminal.
- After a lost connection inside tmux or vim, the new shell starts as a plain terminal.
- Closing a tab in the background no longer switches away from the tab you're on.
- An IPv6 address in `TLS_HOSTNAMES` no longer makes a new certificate on every start.

### Security

- Sign-in guesses sent all at once can't get past the limit on failed sign-ins.
- Slow requests can't tie up the server's connections.

## v1.0.0 — 2026-12-09

First public release.

- SSH terminals in tabs, split into panes. Drag a tab to move it.
- Panes keep running when you leave the page, and come back as you left them.
- An SFTP file browser.
- Saved hosts for each user, with passwords and SSH keys stored encrypted.
- Host export and import, protected by a passphrase.
- Several users, with an admin who manages them.
- HTTPS with a self-signed certificate, your own certificate, or Caddy in front.
