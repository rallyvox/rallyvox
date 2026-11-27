**[简体中文](README.zh-CN.md)** · Website [rallyvox.app](https://rallyvox.app) · **Public Beta**

# RALLYVOX

**Rally your voice, fight as one.**

Open-source, self-hosted game voice that carries a 300-player fight on a single server. A channel tree that shows who is where and who is talking, automatic ducking whenever the FC speaks, an in-house Rust audio relay, zero npm dependencies on the server, and no paid perks.

<p align="center">
  <img src="site/assets/app-desktop-en-dark.webp" alt="RallyVox on desktop: channel tree, channel chat and member list" width="74%">
  <img src="site/assets/app-mobile-en-dark.webp" alt="RallyVox on mobile: channel tree and the always-on voice bar" width="22%">
</p>

## Highlights

- **Fleet command**: priority speech ducks everyone else by 13 dB; broadcast to a whole wing at once; channels can listen in one way to command and admins can monitor a squad, with a marker everyone can see; moderated and queue modes.
- **A YY-style channel tree**: members, roles and who is talking (green) or broadcasting (orange) right in the tree; phones get a dedicated app-like layout in the browser.
- **In-house Rust audio relay**: about 147 MB of memory and p99 ≤ 13 ms in a synthetic 300-user test; in a 30-user test on the same machine it used about 1/18 the memory of LiveKit.
- **Light**: the server uses only Node built-ins, one container plus one SQLite file; nothing to install in the browser, and the Windows app is a Tauri 2 build of about 4.5 MB.
- **Fleet pings**: push to Discord / Telegram / Slack / WeCom / DingTalk / Feishu in one click, members follow the link straight into the channel, and replies are tallied live.
- **Game integrations**: EVE Online SSO assigns roles by corporation, and SeAT / Alliance Auth can sync members through the [bot API](docs/BOT-API.en.md).

> About the numbers: relay memory and latency come from local synthetic tests and a side-by-side comparison on one machine (i5-13400F). Measure on your own network before relying on them.

## Deploy in 5 minutes

On a Linux server with Docker installed (your domain already points at it, ports 80 / 443 are free):

```sh
curl -fsSL https://rallyvox.app/install.sh | sudo sh
```

The script asks for your domain, community name and whether to enable the audio relay, then generates the owner recovery code, `compose.yaml`, `.env` and the HTTPS setup, pulls the image, starts everything and prints the address and owner code. Open the address, use the owner code on the Register tab of the sign-in window to create the owner account, then generate invite links for your members.

Prefer to write the config yourself: download [`compose.yaml`](compose.yaml) and [`.env.example`](.env.example) (copy it to `.env` and fill in `PUBLIC_ORIGIN`, `GUILD_NAME` and `OWNER_CODE`), then run `docker compose up -d`.

- Image `ghcr.io/rallyvox/rallyvox:stable` tracks official releases only, for amd64 and arm64.
- Beyond 12 people in voice, enable the audio relay and open UDP 3479–3486.
- Ports, TURN relay, backups, auto-update and switching between communities on one domain (`HUB_DOMAIN`) are covered in the [deployment guide](docs/DEPLOY.en.md).

## Run locally

Requires Node.js 22.9 or later, no npm install needed:

```sh
npm start
```

Open `http://localhost:7419`; the terminal prints the owner recovery code.

## Quick reference

| Action | Default key | Who |
| --- | --- | --- |
| Talk in the current channel | F7 | Everyone, subject to the channel mode; guests only in the reception channel |
| Shout to a channel / wing | F8 | Server admins (MA) and up; channel admins can broadcast to their own wing |
| Broadcast to everyone | F9 | Server admins (MA) and up |

Roles follow the YY model: Channel Owner (OW), Head Admin (VP), Server Admin (MA), Channel Admin (CA), Subchannel Admin (CA2), Member / VIP, and Guest. Channels can be free, moderated or queue-based. In the browser, hotkeys only work while the page is in the foreground; use the desktop app for global push-to-talk.

## Windows desktop app

[`desktop/`](desktop/) is a light Tauri 2 shell (it reuses the system WebView2 instead of bundling a browser engine) that loads the web interface from your server and adds global push-to-talk, a click-through in-game overlay and a tray icon. Building it needs Rust (MSVC toolchain) and the Tauri CLI:

```sh
cargo install tauri-cli --version "^2" --locked
cd desktop
cargo tauri build
```

## Documentation

- [Deployment guide](docs/DEPLOY.en.md) ([Chinese](docs/DEPLOY.md)): Docker and bare-metal deployment, ports and kernel settings for 300-user voice, backup and restore, auto-update, pre-launch checklist
- [Bot API](docs/BOT-API.en.md) ([Chinese](docs/BOT-API.md)): sync members and send fleet pings from external systems such as SeAT and Alliance Auth
- [Architecture](docs/ARCHITECTURE.md) · [Roadmap](docs/ROADMAP.md) (currently in Chinese)

## Join the beta

Guilds, squads and self-hosters are welcome to try it. Please report bugs, ideas and how it holds up in a real op in [Issues](https://github.com/rallyvox/rallyvox/issues).

## License

[GNU AGPL-3.0](LICENSE) (`AGPL-3.0-only`). If you run a modified version as a service for others, the license requires you to publish your modified source.

Third-party components: interface icons from [Lucide](https://lucide.dev) (ISC, see `public/vendor/lucide/LICENSE`); noise suppression from [web-noise-suppressor](https://github.com/sapphi-red/web-noise-suppressor) (MIT) and [RNNoise](https://github.com/xiph/rnnoise) (BSD-3-Clause), see `public/vendor/noise/NOTICE.txt`.
