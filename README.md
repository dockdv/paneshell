# Paneshell

A small self-hosted web app for SSH.

- Saved hosts for each user.
- Terminals in tabs, split into panes. Drag a tab along the tab bar to move it. A connected pane shows the host address in its title bar.
- Panes keep running when you leave the page. Reload, come back later, sign in again or switch computers, and your tabs come back as you left them.
- An SFTP file browser.

![Paneshell UI](app/paneshell-ui.png)

## Maintenance

Paneshell is meant to stay a simple SSH client. No new features are planned.

The repository is not actively maintained:

- You can open issues, but they are not checked regularly.
- Some may be fixed when time allows, with no promise of when.

If you need a fix or a change, feel free to clone or fork the repository and make it yourself. The MIT License allows it, and the [Developing](#developing) section shows how to build and test the app.

## Running it

The "Docker image" GitHub workflow publishes the image to GHCR as `ghcr.io/dockdv/paneshell`. To run it:

1. Save this as `docker-compose.yml`:

   ```yaml
   services:
     paneshell:
       image: ghcr.io/dockdv/paneshell:latest
       restart: unless-stopped
       ports:
         - "8443:8443"
       volumes:
         - paneshell-data:/data
       # environment:
       #   # Names and addresses for the self-signed certificate, comma-separated.
       #   TLS_HOSTNAMES: "paneshell.lan,10.0.4.30"

   volumes:
     paneshell-data:
   ```

2. Run `docker compose up -d` in the same folder.
3. Open `https://<server>:8443`.
4. Accept the browser's certificate warning. The certificate is self-signed; see [HTTPS](#https) to avoid the warning.

For every option, see the commented example in `app/docker-compose.yml`. To run Caddy in front, see [Caddy in front](#3-caddy-in-front).

The first visitor creates the admin account. The admin adds the other users.

## HTTPS

The app always serves HTTPS, unless it runs behind a proxy that does. There are three ways to set it up.

### 1. Self-signed certificate (the default)

With no other settings, the app creates a self-signed certificate in `/data` on first start.

- It reuses that certificate on later starts.
- It makes a new one when the certificate expires, or when the names change.
- `localhost` is always in the certificate. Add the names and addresses you use to reach the server with `TLS_HOSTNAMES`, for example `paneshell.lan,10.0.4.30`.

Browsers warn about a self-signed certificate. To stop the warning, install `/data/tls-cert.pem` as a trusted certificate on your machines.

### 2. Your own certificate

Mount the certificate files into the container. Then set `TLS_CERT_FILE` and `TLS_KEY_FILE` to their paths.

After renewing the files, send the container `SIGHUP` to load them without a restart:

```
docker kill -s HUP <container>
```

### 3. Caddy in front

`app/docker-compose.caddy.yml` runs Caddy next to the app:

- Caddy serves HTTPS on ports 80 and 443.
- The app serves plain HTTP to Caddy only, with `TLS_DISABLED=true`.

To use it:

1. Create `app/.env` with your domain: `PANESHELL_DOMAIN=paneshell.example.com`.
2. Run `docker compose -f app/docker-compose.caddy.yml up -d`.
3. Open `https://paneshell.example.com`.

By default, Caddy uses its own certificate authority (`tls internal` in `app/Caddyfile`). Browsers warn until you trust Caddy's root certificate. Caddy keeps it in its data volume, at `/data/caddy/pki/authorities/local/root.crt`.

For a Let's Encrypt certificate instead, delete the `tls internal` line. The domain must then point at the server, and ports 80 and 443 must be reachable from the internet.

## Releasing

The workflow takes the image name from a repository variable. Set it once before the first release:

- On GitHub, open **Settings → Secrets and variables → Actions → Variables**.
- Add `IMAGE_NAME` with the image name, for example `paneshell`.

The image is pushed as `ghcr.io/<owner>/<IMAGE_NAME>`. Without the variable, the workflow stops before doing anything.

Releases are started by hand:

1. On GitHub, open **Actions → Docker image → Run workflow**.
2. Choose which part of the version to increase: patch, minor or major. Or choose **replace** to rebuild the latest version under the same number.

The workflow then:

- works out the next version from the highest `vX.Y.Z` git tag;
- type-checks the app and runs the tests, and stops if either fails;
- tags the commit with the new version;
- builds the image and pushes it as that version and as `latest`.

If the build fails or is cancelled, the version tag is removed again.

**Replacing a version** pushes the new image over the old one, then moves the version's tag to the new commit.

- If the build fails, the old image and tag stay as they were.
- Anyone already running that version has to pull the image again.

**Release notes, optional.** Set a second repository variable, `PUBLISH_RELEASE`, to `true`. Then each release also:

- needs an entry for its version in `CHANGELOG.md`, under a heading like `## v1.2.3 — 2026-12-09`. Without one, the workflow stops before the tests, so nothing is tagged or built;
- creates a GitHub Release for the new tag, with that entry and the image name as its notes. Replacing a version updates the notes of its existing release.

Write the entry before starting the release, and pick the bump that gives its version. Without the variable, `CHANGELOG.md` is not read and no GitHub Release is made.

## The host list

- **Collapse the sidebar:** the **«** button next to the app name folds the sidebar into a thin strip, and **»** brings it back.
- **Fold groups:** click a group's header to fold or unfold it. The **⊟** button beside the search box folds every group, and **⊞** unfolds them all.
  - Every group starts folded after you sign in.
  - A reload keeps the groups and the sidebar as you left them.
- **Groups:** type a name in a host's **Group** box. The sidebar shows each group under a header; click it to fold or unfold. Your browser remembers which groups are folded.
- **Order:** drag a host by its grip (⠿).
  - Drop it on another host to put it before or after that host.
  - Drop it on a group header to move it to the end of that group.
  - Drop it on the empty space below the list to take it out of its group.
- **Touch screens** can't drag hosts or tabs. Change a host's group in its form instead.
- **Search:** type in the box above the list. It matches parts of the name, address, username or group. Several words must all match.
  - **Enter** opens a terminal on the first match. **Esc** clears the box.
  - Groups with matches open while you search.
- **Clone:** open a host and press **Duplicate**. The copy appears right after the original.
  - Leave the secret boxes empty to keep the saved password or key.
  - The trusted host key is kept if the address and port stay the same.
- **See a saved password or key:** open the host or credential and press the eye (👁) next to it. Press it again to hide it.
  - The first time, Paneshell asks for your own password.
  - After that, eyes in any form show values without asking for 10 minutes. An admin can change how long.
  - The time counts from when you typed the password, and covers only that browser's sign-in.
  - The first time in a form, it asks for your own Paneshell password.
- **Remove a saved passphrase:** press the ✕ next to it, then save. The key stays.
- **Wake a host:** give it a **MAC address** in its form, then press its ⏻ button. See [Waking hosts](#waking-hosts).

## Waking hosts

The ⏻ button next to a host opens its wake window.

- The window pings the host every few seconds while it is open. It shows **Alive** in green or **Off** in red, with a log of the pings.
- **Wake** sends Wake-on-LAN packets to the MAC address in the window. It starts as the host's saved one. A change there is used only for that wake; to change the saved one, edit the host.
- The host's network card must have Wake-on-LAN turned on, in its BIOS or UEFI and in its operating system.

Paneshell's own server sends the packets and the pings:

- The packets go to the broadcast address in the settings, `255.255.255.255` by default, and to the host's address.
- A broadcast reaches only the server's own network. So the host must be on the same network as the server.
- **In Docker, this needs `network_mode: host`.** A broadcast from Docker's own network doesn't reach the LAN. Uncomment the line in `app/docker-compose.yml`. The `ports` then don't apply: the app listens on `server.port` of the machine itself.
- Behind Caddy, with `app/docker-compose.caddy.yml`, waking doesn't reach the LAN. The ping still works.

## Panes that keep running

Your shells and file panes run on the server, not in the page. So leaving the page doesn't end them:

- **Reload, or close the tab or the browser,** and open the app again: the same tabs, splits and panes come back.
- **Sign out and sign in again:** the same. Signing out ends only the sign-in.
- **Open the app on another computer:** the tabs come back there too. The pane moves there, and the first computer shows **Take back** to move it back.

A terminal comes back with its screen and scrollback as they were, including programs like vim or htop. A files pane opens the folder it had.

A pane ends only when:

- you close the pane or its tab;
- the shell exits, or the connection to the host drops;
- no page has shown it for the pane lifetime, 30 days by default. An admin can change it under **Settings → Server**;
- the app's server or container restarts. The tabs still come back, with new shells.

For a shell that must survive a restart too, run tmux on the host.

## Copying and pasting in a terminal

- **Select text** with the mouse, and it is copied at once.
- **Ctrl+C** copies the selected text and clears the selection. With nothing selected, it interrupts the program as usual.
- **Ctrl+Shift+C** copies, as in Linux terminals.
- **Ctrl+V** and **Ctrl+Shift+V** both paste text.
  - Neither sends a `^V` to the host, so nothing can receive a literal `^V`. Bash's "type the next key literally" with Ctrl+V is not available. In vim, use **Ctrl+Q** for block selection instead.
- **tmux:** what you copy in tmux, by mouse or in copy mode, lands in your clipboard too.
  - This needs tmux's `set-clipboard` to be `external` or `on`. `external` is the default.
  - If it doesn't work, add `set -g set-clipboard on` to `~/.tmux.conf` on the host.
  - Neovim and other programs that copy through the terminal (OSC 52) work the same way.
- **Programs that take over the mouse,** such as tmux with mouse mode on, or vim: hold **Shift** while dragging, or **Option** on a Mac, to select with the terminal instead.
- A host can put text on your clipboard this way, but it can never read your clipboard.
- The clipboard works only over HTTPS, or on `localhost`.

## Signing in to hosts

Each host has one sign-in method:

- **Password:** saved, encrypted, in the data folder.
- **Password, asked when connecting:** nothing is saved.
  - A terminal pane asks in the terminal, like `ssh`. Ctrl+C cancels.
  - A files pane asks in a dialog.
  - Servers that ask their own questions, such as a one-time code, get those questions shown as they are.
- **Private key:** saved, encrypted.
  - Leave the passphrase empty to type it each time you connect.
  - To stop using a saved passphrase, paste the key again and leave the passphrase empty.

There is one try per connection. After a wrong password or passphrase, press **Reconnect**.

The connect timeout (`ssh.readyTimeoutSeconds`) doesn't count the time you take to type.

### Credentials

A credential is a saved sign-in under a name, such as "Deploy key". Several hosts can share it.

- **Add one** under **Settings → Credentials**, at the bottom of the sidebar. It takes a method that saves a secret: a password or a private key. "Password, asked when connecting" saves nothing, so it is offered on the host only.
- **Use one** by picking it under **Credential** in the host form. The host keeps its own username.
- **Change it once,** for example a new password, and every host that uses it picks it up on its next connection.
- **Deleting** a credential that hosts still use is refused. Move those hosts to another sign-in first.

Picking a credential clears the host's own saved secret. To switch the host back, choose **None** and enter its secret again.

Credentials are private to each user, like hosts.

## Exporting and importing hosts

Export and import live under **Settings → Import & export**, at the bottom of the sidebar.

**Export** downloads one file with all your hosts and credentials:
- groups, order, trusted host keys and MAC addresses;
- passwords and keys, encrypted with a passphrase you choose.

Keep the passphrase: the file can't be opened without it.

**Import** reads such a file into your account, on this server or another one, or for another user.
- Hosts are only added, at the end of their groups. Nothing you have is replaced.
- A host with the same name, address, port and username as one you have is skipped.
- A credential with a name you already use isn't imported. The hosts use yours, with your secret.
- If anything in the file is refused, nothing is imported, and the message names the host.

## Your data

Everything lives in the `/data` volume:

- `paneshell.db` holds users, sessions, hosts, credentials, and each user's saved tabs.
- `secret.key` encrypts the saved passwords and keys, of hosts and credentials.
- `tls-cert.pem` and `tls-key.pem` are the self-signed HTTPS certificate, when it is in use.

**Back up both files together.** Without `secret.key`, the saved secrets can't be read.

The app runs as user `1000:1000` (`node`). If `/data` is a host folder and that user can't write to it, the app stops at start-up with a `Can't write to …` message. To fix it, run `chown -R 1000:1000 <that folder>` on the host, or use the named volume from the compose file.

## Settings

Limits and timings live in `app/config/settings.json`. Examples are the session lifetime, the sign-in attempt limit, SSH timeouts and the upload limit.

`app.title` is the name shown in the browser tab, the sidebar header and the sign-in page. It must not be empty.

The `terminal` settings set what each user can pick under **Settings → Terminal**:
- `fontSize` is the default size in pixels. A user's own size must lie between `fontSizeMin` and `fontSizeMax`.
- `fonts` lists the fonts on offer. Each has a `label`, shown in the list, and a `family`, a CSS font stack such as `'JetBrains Mono', monospace`. The first is the default.
- Most fonts come with the app, so every user sees them. Such a font names its `stylesheets`, which the build copies from the font's `@fontsource` package.
- A font without `stylesheets`, marked "if installed" in the list, shows only on a computer that has it. Otherwise the browser's monospace font stands in.
- To add a bundled font:
  1. Add its `@fontsource/<name>` package to `app/package.json`.
  2. Add an entry with `"stylesheets": ["fonts/<name>/400.css", "fonts/<name>/700.css"]`. Its `family` must use the font name from that package's CSS.
  3. Rebuild the image.
- The server refuses to start if a font's stylesheets are missing from the image. A mounted `settings.json` can only offer fonts the image bundles.
- If a font is removed from the list, or the limits change, users whose choice is no longer allowed get the defaults.

**Settings an admin can change in the app.** Four settings can also be changed by an admin under **Settings → Server**, for everyone:

| Setting | What it is | Default | Range |
|---|---|---|---|
| `terminal.scrollback` | Lines each terminal keeps to scroll back through | 10,000 | 1,000–100,000 |
| `panes.detachedHours` | How long a pane keeps running with no page showing it | 720 (30 days) | 1–2,160 (90 days) |
| `auth.sessionLifetimeHours` | How long a sign-in lasts | 720 (30 days) | 1–8,760 (365 days) |
| `auth.secretConfirmMinutes` | How long saved passwords and keys can be shown after you type your password | 10 | 1–60 |

- The settings file holds each default and its range, in the setting's `…Min` and `…Max` neighbours. A value saved in the app overrides the default, within that range.
- If you narrow a range in the file so that a saved value falls outside it, the default applies again.
- **Scrollback:** the server keeps the same history for each running terminal, so it can come back after a reload. A change applies to the server's copies at once, and to open pages once they reload. On a busy server, a lower value uses less memory.
- **Pane lifetime:** a change applies at once, also to panes already waiting.
- **Sign-in lifetime:** a change applies to new sign-ins. Existing ones keep the expiry they got.
- **Showing saved secrets:** a change applies the next time someone types their password. A window already open keeps its end.
- **Your own settings file:** if `SETTINGS_FILE` points to your own copy, it must also have `auth.secretConfirmMinutes`, `auth.secretConfirmMinutesMin` and `auth.secretConfirmMinutesMax`, or the server refuses to start.

The `wakeOnLan` settings are for the wake window:
- `port` is the UDP port the wake packets go to, and `broadcastAddress` the IPv4 broadcast address.
- `packets` is how many packets each wake sends, `packetGapMs` apart.
- `pingIntervalSeconds` is the wait after one ping before the next. `pingTimeoutSeconds` is how long a ping waits for a reply, and `commandTimeoutSeconds` the longest a ping may run.
- `localPing` is the ping program and its arguments. `{address}` and `{timeoutSeconds}` stand for their values.
- `pingTimePattern` finds the reply time in the ping's output, in its first group.
- A settings file of your own must have the whole `wakeOnLan` block, or the server refuses to start.

The `transfer` settings are for host export files:
- `maxImportBytes` is the largest file an import accepts.
- `scrypt` sets how hard the passphrase is to guess: scrypt's N (`cost`, a power of two), r (`blockSize`) and p (`parallelization`). The values are saved in each file. An import refuses a file whose values are higher than this server's.

There is no password policy. Any password that isn't empty is accepted.

To change them, mount your own copy over `/app/config/settings.json`, which is the path inside the container.

These environment variables are also read:

| Variable | Purpose |
|---|---|
| `PORT` | Overrides `server.port` from the settings file. |
| `APP_TITLE` | Overrides `app.title` from the settings file. Ignored when empty. |
| `DATA_DIR` | Where the data lives. The image sets `/data`. |
| `SECRET_KEY` | The encryption key, as 32 bytes in base64. Without it, `secret.key` is used. |
| `TLS_HOSTNAMES` | Names and addresses for the self-signed certificate, comma-separated. |
| `TLS_CERT_FILE`, `TLS_KEY_FILE` | Your own certificate and key. Set both, or neither. |
| `TLS_DISABLED` | `true` serves plain HTTP. Only for running behind a proxy that serves HTTPS. |
| `TRUST_PROXY` | Set behind a reverse proxy: a hop count such as `1`, or trusted addresses. |
| `SETTINGS_FILE` | Path to a different settings file. |
| `APP_VERSION` | The release version, shown next to the app's name. The image sets it. |

## Behind another reverse proxy

If you already run a proxy such as nginx or Traefik, point it at the app's port. Then:

- Set `TLS_DISABLED=true` if the proxy talks plain HTTP to the app. Leave it unset if the proxy talks HTTPS to the app.
- The proxy must pass WebSocket upgrades on `/ws`.
- The proxy must keep the original `Host` header. The server checks that WebSocket requests come from the same site.
- Set `TRUST_PROXY` so the server sees HTTPS and the real client address.

## Developing

Run these in the `app/` folder:

- `npm run build` builds the server and the web UI into `dist/`, with the bundled fonts.
- `npm test` runs the unit tests.
- `npm run type-check` checks the types.
- `npm run dev:web` runs the UI with live reload. It forwards API calls to a server started with `npm start`, over HTTPS without checking the self-signed certificate.

## License

Paneshell is released under the MIT License. The full text is in `LICENSE`.

The bundled terminal fonts keep their own licences, which ship inside each `@fontsource` package.
