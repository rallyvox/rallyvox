**[简体中文](README.zh-CN.md)** · Website [rallyvox.app](https://rallyvox.app) · [Plugins](https://rallyvox.app/plugins.html?lang=en) · **Public Beta**

# RALLYVOX

**Rally your voice, fight as one.**

RallyVox is open-source, self-hosted voice chat for gaming communities. Guests join without signing up. Squads talk in separate channels while leaders can address one group or broadcast to everyone with automatic ducking. The host can remove all temporary guests in one click after the event.

## Joining your team

There is no central RallyVox server. **Ask your guild host or team leader for the server link.** Open it in your browser, or enter the server address when you first launch the app.

- **Temporary guest link** — enter a nickname to join the assigned voice channel in about 3 seconds. No account remains after the host removes you.
- **Member invite** — register a community account to keep your roles, private channel access and chat history between events.

<p align="center">
  <img src="site/assets/app-desktop-en-dark.webp" alt="RallyVox on desktop: channel tree, channel chat and member list" width="74%">
  <img src="site/assets/app-mobile-en-dark.webp" alt="RallyVox on mobile: channel tree and the always-on voice bar" width="22%">
</p>

## Highlights

- **Hierarchical command**: priority speech ducks everyone else by 13 dB; broadcast to sub-channels at once; channels can listen in one way to command and admins can monitor a channel, with a visible marker everyone can see; moderated and queue modes.
- **Nested channel tree & mobile UI**: members, roles and who is talking (green) or broadcasting (orange) right in the tree; phones get a dedicated app-like layout right in the browser.
- **Privacy & private channels**: role-based visibility for headcounts and other channels' rosters, server-side hidden private channels, up to 100 orthogonal access groups, and shared-device audit hints.
- **Multi-community & live admin**: host multiple communities on one server with standalone portals (`/g/<slug>` or wildcard subdomains), a 4-step web setup wizard, zero-restart SMTP / TURN configuration, and one-click online backups.
- **Rust audio relay (SFU)** tested on a 4 vCPU / 8 GB Linux cloud VM with a separate load generator on the same LAN. Relay latency excludes internet RTT and device codecs.
  - 500 users in one room, 25 simultaneous speakers plus two commanders — 100% delivery, 6.59 ms relay P95, 229 Mbps outbound, ~350 MB total RAM.
  - 1,000 users across rooms, 29 simultaneous speakers — 99.9% delivery, 5.56 ms relay P95, ~220 Mbps outbound, ~565 MB total RAM.
  - 1,000 users with two commanders speaking steadily — 100% delivery, just 115 Mbps outbound.
- **Lightweight clients and server** — join from a browser or use the Tauri 2 Windows installer (about 2.2 MB). The server uses only Node built-ins, one container and one SQLite file.
- **Rally notifications**: push to Discord / Telegram / Slack / WeCom / DingTalk / Feishu in one click, members follow the link straight into the channel, and replies are tallied live.
- **Open plugins & Bot API**: connect any game community or custom auth portal through [Bot API v1](docs/BOT-API.en.md). Official beta plugins are available for [SeAT 5](https://github.com/rallyvox/seat-connector-rallyvox) and [Alliance Auth 4/5](https://github.com/rallyvox/aa-rallyvox) — see the [Plugins & integrations](https://rallyvox.app/plugins.html?lang=en) page.

## Deploy in 5 minutes

Start with a Linux server, a domain pointing to it and network access to pull container images. Install Docker with Compose v2 or allow the script to install Docker. Then run the following command on the server.

```sh
curl -fsSL https://rallyvox.app/install.sh | sudo sh
```

The script lets you pick how the server is reached (automatic HTTPS with Caddy, or a local port only behind your own Nginx or other reverse proxy), asks for your domain and whether to enable the audio relay and a local TURN relay, checks for port conflicts and the local firewall, generates the recovery code, `compose.yaml` and `.env`, pulls the image, starts everything and prints a one-time web setup link. Open it in your browser and finish in 4 steps:

1. **Health check**: HTTPS, audio relay, SQLite and automatic backups, plus a one-click test of whether your cloud security group lets the voice UDP ports through (no microphone access needed).
2. **Admin account**: username, display name and password, email optional.
3. **Site & community**: an optional site name; create your first community now, or skip it and run the server as admin only.
4. **Email & finish**: optionally set up SMTP for email verification and password recovery, or skip it.

You are signed in afterwards; generate invite links for your members and you are done. For day-to-day operations run `sudo rallyvox` on the server: a numbered menu covers status and a voice health check, live logs, one-step upgrades (with an automatic backup first), online backup and restore, changing the domain or access mode, the TURN relay, showing or resetting the recovery code, restart, cleaning up old images and uninstalling, so you never have to edit config files by hand.

Prefer to write the config yourself: download [`compose.yaml`](compose.yaml) and [`.env.example`](.env.example) (copy it to `.env` and fill in `PUBLIC_ORIGIN` and `OWNER_CODE`), run `docker compose up -d`, then paste `OWNER_CODE` into step 1 of the setup wizard.

- Image `ghcr.io/rallyvox/rallyvox:stable` tracks official releases only, for amd64 and arm64.
- Beyond 12 people in voice, enable the audio relay and open UDP 3479–3486.
- Ports, TURN relay (including the standalone relay script `install-turn.sh`), custom subdomains, backups, auto-update and switching between communities on one domain (`HUB_DOMAIN`) are covered in the [deployment guide](docs/DEPLOY.en.md).

## Run locally

Requires Node.js 22.13 or later, no npm install needed:

```sh
npm start
```

Open `http://localhost:7419`; the terminal prints the owner recovery code.

## Quick reference

| Action | Default key | Who |
| --- | --- | --- |
| Talk in the current channel | F7 | Everyone, subject to the channel mode; guests only in the reception channel |
| Shout to a channel / sub-channels | F8 | Server admins (MA) and up; channel admins can broadcast to their own sub-channels |
| Broadcast to everyone | F9 | Server admins (MA) and up |

Roles are structured into 8 tiers: Channel Owner (OW), Head Admin (VP), Server Admin (MA), Channel Admin (CA), Subchannel Admin (CA2), Member / VIP, and Guest, alongside orthogonal access groups for private channels. Channels can be free, moderated or queue-based. In the browser, hotkeys only work while the page is in the foreground; use the desktop app for global push-to-talk.

## Windows desktop app

[`desktop/`](desktop/) is a light Tauri 2 shell (it reuses the system WebView2 instead of bundling a browser engine) that loads the web interface from your server and adds global push-to-talk, a click-through in-game overlay and a tray icon.

- **Microsoft Store (recommended, officially signed)**: install directly from [Microsoft Store](https://apps.microsoft.com/detail/9ncqqzm07366) with no SmartScreen prompt and automatic store updates.
- **Windows downloads** — the v0.9.0 installer (`.exe`) is about 2.3 MB and the portable build (`.zip`) about 2.9 MB. See [GitHub Releases](https://github.com/rallyvox/rallyvox/releases/latest) for exact sizes.
- **Build from source** (needs Rust MSVC toolchain and Tauri CLI): `cargo install tauri-cli --version "^2" --locked && cd desktop && cargo tauri build`.

## Documentation

- [User guide](https://rallyvox.app/guide.html?lang=en) · [Plugins & integrations](https://rallyvox.app/plugins.html?lang=en)
- [Deployment guide](docs/DEPLOY.en.md) ([Chinese](docs/DEPLOY.md)): Docker and bare-metal deployment, server sizing and relay tuning for large groups, custom subdomains, backup and restore, auto-update
- [Bot API](docs/BOT-API.en.md) ([Chinese](docs/BOT-API.md)): sync members, roles, access groups, blacklists and rally notifications from external systems
- [Architecture](docs/ARCHITECTURE.md) (in Chinese)

## Join the beta

Guilds, squads and self-hosters are welcome to try it. Please report bugs, ideas and how it holds up in real sessions in [Issues](https://github.com/rallyvox/rallyvox/issues) or [Discussions](https://github.com/rallyvox/rallyvox/discussions).

## License

Copyright (c) 2025-2026 The RallyVox Authors

### Dual licensing

Use RallyVox under the [GNU Affero General Public License](LICENSE)
(`AGPL-3.0-only`) or contact [licensing@rallyvox.app](mailto:licensing@rallyvox.app)
for a separate Commercial License. Under the AGPL, if you modify RallyVox,
you must prominently offer users interacting with that version over a
network access to its corresponding source at no charge.

### Trademark notice

The open-source license grants no trademark rights. See the
[trademark policy](TRADEMARK.md) for permitted references and fork branding.

### Contributor agreement

Please sign the [Contributor License Agreement](CLA.md) when prompted on
your pull request. You retain copyright and allow dual licensing.

### Third-party components

- [Lucide and Feather-derived icons](public/vendor/lucide/LICENSE) use ISC and MIT, respectively.
- [@sapphi-red/web-noise-suppressor](public/vendor/noise/LICENSE) uses MIT with [local patches](public/vendor/noise/NOTICE.txt).
- [RNNoise](public/vendor/noise/LICENSE-RNNOISE) uses BSD-3-Clause.
- See [NOTICE](NOTICE) and the [Rust dependency inventory](THIRD_PARTY_LICENSES.txt) for the SFU and desktop shell.
