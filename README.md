<img src="site/assets/icon.svg" width="72" alt="">

# RallyVox

**Self-hosted voice chat for gaming communities.** Run squad channels, call the fleet together and bring guests into voice with a link.

![Server](https://img.shields.io/badge/server-v0.9.3-0369a1) ![Desktop](https://img.shields.io/badge/desktop-v0.9.0-146534) [![License](https://img.shields.io/badge/license-AGPL--3.0-475569)](LICENSE)

[Website](https://rallyvox.app/?lang=en) · [Player guide](https://rallyvox.app/guide.html?lang=en#player) · [Downloads](https://rallyvox.app/?lang=en#start-download) · [Chinese README](README.zh-CN.md) · **Public beta**

<picture>
  <source media="(prefers-color-scheme: light)" srcset="site/assets/app-desktop-en-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="site/assets/app-desktop-en-dark.webp">
  <img src="site/assets/app-desktop-en-dark.webp" width="100%" alt="A 150-member fleet with priority speech, a highlighted mention and Bravo Squad selected for F8">
</picture>

## Why RallyVox

- **Keep squad chat open.** Command calls lower other voices by 13 dB. The speaking strip keeps active calls visible while chat scrolls.
- **Bring in guests quickly.** Send a temporary link for a single operation and clear guest access together when it ends.
- **Own your community.** Host multiple communities on one server with private channels, access groups and independent portals. Zero paid perks.

- **Open plugins & Bot API**: connect any game community or custom auth portal through [Bot API v1](docs/BOT-API.en.md). Official beta plugins are available for [SeAT 5](https://github.com/rallyvox/seat-connector-rallyvox) and [Alliance Auth 4/5](https://github.com/rallyvox/aa-rallyvox) — see the [Plugins & integrations](https://rallyvox.app/plugins.html?lang=en) page.

## Fleet Command & In-Game Overlay

<p><img src="site/assets/scene-overlay-en.webp" width="100%" alt="Transparent overlay showing a priority commander, a cross-channel shout and active pilots over an illustrative fleet scene"></p>

Hold a key to talk. The browser tab needs focus. The [desktop app](desktop/) supports global hotkeys while the game has focus. Rebind keys in **Personal settings → Shortcuts**.

| Default | Destination | Who can use it |
| --- | --- | --- |
| F7 | Current channel | Members allowed to speak under channel rules. Guest-role accounts speak in reception; temporary guests speak where their link allows. |
| F8 | Selected channel, branch or group. Your device saves the target per community. | MA and above or members with delegated shout permission. Channel admins can also address their own top-level branch. |
| F9 | Entire community | MA and above or members with delegated shout permission. |

## Join from Anywhere

Ask your host for the server address or an invite. Open a guest link and choose a callsign, or use a member invite to create a persistent account.

| Platform | Getting started |
| --- | --- |
| Browser | Open the link, allow microphone access and join a channel. |
| Windows | [Microsoft Store](https://apps.microsoft.com/detail/9ncqqzm07366) recommended for signed distribution and automatic updates. [Installer (~2.3 MB) and portable ZIP (~2.9 MB)](https://github.com/rallyvox/rallyvox/releases/tag/v0.9.0) also available. |
| macOS · Experimental | [Apple Silicon (~2.8 MB) and Intel (~3.0 MB)](https://github.com/rallyvox/rallyvox/releases/tag/v0.9.0). Browser voice is the simplest reliable option. |
| Android | [Install the APK (~652 KB)](https://github.com/rallyvox/rallyvox/releases/download/v0.9.0/RallyVox-0.9.0-android.apk). |
| iOS PWA | In Safari choose **Share → Add to Home Screen**. Keep the app in front during voice. |
| OBS Browser Source | Copy the link from **Personal settings → In-game overlay** and add it as a Browser Source. Keep the link private. |

On macOS, move RallyVox to Applications. If Gatekeeper blocks a verified build you trust, use **Open Anyway** or run `xattr -cr /Applications/RallyVox.app`. Allow **Input Monitoring** and **Accessibility** for background hotkeys.

<p align="center">
  <img src="site/assets/app-mobile-en-dark.webp" width="32%" alt="Mobile channel tree with a mention badge and voice controls">
  <img src="site/assets/scene-mobile-console-en.webp" width="32%" alt="Expanded mobile voice console with speakers and a bounded queue">
</p>

## Deploy in 5 Minutes

Point a domain at a Linux server with Docker Compose v2, or let the installer set up Docker. Run this on the host.

```sh
curl -fsSL https://rallyvox.app/install.sh | sudo sh
```

Choose automatic HTTPS or your own reverse proxy. **Above 12 concurrent voice users, enable the Rust WebRTC SFU** and open UDP 3479–3486. Use the one-time setup link to check connectivity, create an admin account, configure a community and optionally add email. Save the recovery code privately.

![Server overview with voice connectivity tests and online backups](site/assets/guide/guide-admin-overview-en.webp)

For manual deployment, start with [compose.yaml](compose.yaml) and [.env.example](.env.example). The stable image supports amd64 and arm64. See the [deployment guide](docs/DEPLOY.en.md) for TURN, DNS and upgrades.

## Performance & Adaptive Bandwidth

| Users in a room | Target uplink | Packet duration at negotiation |
| --- | --- | --- |
| Under 50 | 40 kbps | 20 ms |
| 50–149 | 32 kbps | 20 ms |
| 150+ | 24 kbps | 40 ms |

Bitrate adjusts live. Commanders, room managers and members with priority permission keep a **32 kbps floor**. Set `SFU_EGRESS_MBPS` to a soft outbound budget across workers. Zero disables the budget. Under pressure the SFU reduces ordinary speaker slots while keeping pinned speakers eligible.

Project load tests used a 4 vCPU / 8 GB Linux cloud VM and a separate generator on the same LAN. Relay P95 excludes internet latency and device codecs. Results depend on speaker count, room layout and host networking. See [server sizing and tuning](docs/DEPLOY.en.md).

| Test | Delivery | Relay P95 | Outbound | Total RAM |
| --- | --- | --- | --- | --- |
| 500 in one room, 25 speakers + 2 commanders | 100% | 6.59 ms | 229 Mbps | ~350 MB |
| 1,000 across rooms, 29 speakers | 99.9% | 5.56 ms | ~220 Mbps | ~565 MB |
| 1,000 users, 2 steady commanders | 100% | — | 115 Mbps | — |

## Self-Hosted Reliability & Built-in Diagnostics

Open the voice bar status to check the SFU connection, direct or relayed route, RTT, jitter, packet loss, bitrate and microphone level. Retry, open audio settings or copy diagnostics for your host.

![Voice and network diagnostics with audio devices and live microphone meter](site/assets/scene-voice-diagnostics-en.webp)

- **Storage** — Online backups and WAL-safe restore protect SQLite data. Image quotas and low-disk alerts help hosts manage space.
- **Voice** — A per-worker SFU watchdog monitors relay health.
- **Windows** — WebView2 recovery helps with blank windows. For persistent rendering problems, choose **Compatibility mode (Disable GPU)** from the tray and restart.

## Run locally

Requires Node.js 22.13 or later, no npm install needed:

```sh
npm start
```

Open `http://localhost:7419`; the terminal prints the owner recovery code.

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
