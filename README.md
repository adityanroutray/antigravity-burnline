<div align="center">
  <img src="assets/logo.svg" width="64" height="64" alt="Antigravity Burnline logo" />
  <h1>Antigravity Burnline</h1>
  <p>A tiny local plugin for Google Antigravity that tells you if your 5-hour and weekly quota will last until reset.</p>
  <p><strong>v1.0.1 &middot; 0 npm dependencies &middot; 0 MCP tools &middot; 0 prompt tokens</strong></p>
  <p><a href="https://github.com/adityanroutray/antigravity-burnline/releases/tag/v1.0.1">Download v1.0.1 ZIP</a></p>
</div>

<p align="center">
  <img src="assets/screenshots/sidebar-burnline.png" width="620" alt="Burnline Weekly Limit card with Burnline, Liveburn, and Safe speed" />
</p>

<p align="center">
  <img src="assets/screenshots/overlay-titlebar.png" width="320" alt="Title Bar overlay showing Weekly, 5-Hour, and Context rings" />
  <br />
  <img src="assets/screenshots/overlay-composer.png" width="620" alt="Chat Box strip showing Think Time, Last Reply, Chat Cost, Weekly, 5-Hour, and Context" />
</p>

---

Every time Google drops a surprise reset (or you spin up a few long agent sessions), the same two questions show up: how much quota is actually left, and am I burning it too fast to make it to the next reset?

Antigravity already shows percentages, but a raw number like `68% left` does not tell you whether you are ahead of schedule, right on pace, or draining your week in two days.

Think of it like a **big water tank** (your fixed 7-day weekly limit) and a **small glass** (your rolling 5-hour limit that starts when you send a message). Refilling the glass does nothing if the tank runs dry. Burnline tracks both at the same time, compares them to the time left on each reset clock, and puts one calm marker right on your ring or bar.

## Burnline, Liveburn, and Safe speed

Open any quota card (or hover the overlay) to see three plain numbers:

| Metric | What it means |
| :--- | :--- |
| **Burnline** | Where you stand right now against the reset clock: `Plenty left (X%)`, `X% left`, `On track`, `Fast (X% ahead)`, or `Too fast (X% ahead)`. Also flags `Not started`, `Weekly low (X%)`, and `Weekly empty` on the 5-hour window. |
| **Liveburn** | One-word read on your current speed: `Normal`, `Burning`, `Bleeding`, `Idle`, `Measuring...`, or `Blocked`. For Weekly (with 1+ day left) it compares your actual last 24h usage directly against your daily safe limit instead of multiplying a short coding burst by 24. |
| **Safe speed** | How fast you can spend and still reach reset (`~15.3% / day` for Weekly, `~12% / hr` or `~70% left in 38m` for 5-Hour). |

Below those, each card also shows `Session usage` (`%` used and tokens), `Session cost`, and `Tokens Left`. When Antigravity gives a manual reset or pre-reset chats distort the weekly cost ratio, Burnline measures the real tank-to-glass ratio from overlapping live drops (`Δ5h ÷ Δwk`) so the token estimate stays grounded.

## What else is inside

- **Live overlays (optional):** Top-right Title Bar pill and a slim strip above the Chat Box showing `Weekly`, `5-Hour`, and `Context` with stacked reset countdowns, vertically centered percentages, and divider lines. The Chat Box strip adds `Think Time`, `Last Reply`, and `Chat Cost` on the left. Percentages stay neutral white until you hit warning or critical thresholds, when they shift to amber or red.
- **Context Window:** Exact prompt token ring (`input + cacheRead`) that matches Antigravity's built-in counter, with category breakdown and instant `/compact` detection.
- **Prompt Cache:** Hit rate bar, cached vs fresh input, estimated savings, and a clickable `Last reply` row that expands your last 5 replies with token count and estimated cost.
- **Usage History & Chats:** GitHub-style activity heatmap (daily, weekly, monthly, all-time), per-model breakdown, and a per-chat list you can expand to see recent steps.
- **Customization:** Auto, Light, or Dark theme. Pick Rings or Bars separately for the sidebar, Title Bar, and Chat Box. Toggle the Burnline marker independently on Rings and Bars. Toggle `Think Time`, `Last Reply`, and `Chat Cost` individually in the Chat Box strip. Switch between USD (`$`) and INR (`₹`) with a manual rate or one-click live fetch. Adjust the refresh interval (`2s`, `3s`, `5s`, `10s`).

## More screenshots

<table>
  <tr>
    <td align="center" valign="top"><img src="assets/screenshots/sidebar-live.png" width="270" alt="Live tab with Context Window and Prompt Cache" /><br /><sub>Live tab</sub></td>
    <td align="center" valign="top"><img src="assets/screenshots/sidebar-usage.png" width="270" alt="Usage tab heatmap and totals" /><br /><sub>Usage tab</sub></td>
    <td align="center" valign="top"><img src="assets/screenshots/sidebar-settings.png" width="270" alt="Settings tab with Appearance, Display, and Overlay controls" /><br /><sub>Settings tab</sub></td>
  </tr>
</table>

## Sidebar vs overlay setup

The sidebar works right away with no flags or restarts. The Title Bar and Chat Box overlays are opt-in and never modify `app.asar`, `config.json`, or your Dock.

| Mode | Setup | Debug port |
| :--- | :--- | :---: |
| Right sidebar (`Burnline` tab) | Works immediately after install | No |
| Title Bar and Chat Box strips | Click `Relaunch` under Settings to restart Antigravity with `--remote-debugging-port=0` | Yes (opt-in) |

Both **macOS** and **Windows** auto-relaunch and overlay injection are tested and working (`~/Library/Application Support/Antigravity/DevToolsActivePort` on macOS, `%APPDATA%\Antigravity\DevToolsActivePort` on Windows).

## Install

No extra downloads or `npm install` needed. Antigravity runs the plugin using its own built-in runtime (Node 24 with `node:sqlite` and `WebSocket`). Node 22.5+ is only needed if you run the unit tests yourself.

### Easiest way (let Antigravity install it)

Paste this into your Antigravity chat:

> Install the Antigravity Burnline plugin from https://github.com/adityanroutray/antigravity-burnline

Then click the **three dots (`...`) -> Plugins -> Burnline** to open it.

### Manual install

Tested on **macOS** and **Windows**. Download the [v1.0.1 ZIP](https://github.com/adityanroutray/antigravity-burnline/releases/tag/v1.0.1) and unzip it into:

- **macOS:** `~/.gemini/config/plugins/`
- **Windows:** `%USERPROFILE%\.gemini\config\plugins\` (no Admin or Developer Mode required)

Make sure the folder inside `plugins\` is named `antigravity-meter` (with `plugin.json` directly inside it).

For developers cloning with Git on macOS:

```bash
git clone https://github.com/adityanroutray/antigravity-burnline.git
ln -s "$(pwd)/antigravity-burnline" ~/.gemini/config/plugins/antigravity-meter
```

Then click the **three dots (`...`) -> Plugins -> Burnline** to open it.

## Privacy and notes

- All telemetry stays local (`127.0.0.1` loopback RPC plus read-only `conversation_summaries.db`).
- No analytics, no tracking, no auto-updater, no proxy, no account vault.
- The only outbound network request is optional: clicking **Settings -> Live** fetches the USD to INR rate from `open.er-api.com`.
- Antigravity exposes `% remaining` and reset timestamps directly. Dollar and token-pool figures are cost-weighted estimates using public per-1M API reference prices.

## Tests

```bash
node --test sidecars/panel/burnline.test.mjs
```

## Roadmap

- Standalone macOS app (no debug port needed, stays available alongside a normal Antigravity launch).

## Questions and feature requests

If you run into an issue, have a question, or want to suggest a feature, reach out at [adityanroutray.online/#contact](https://adityanroutray.online/#contact).

## License

MIT. Built by [Adityan Routray](https://www.adityanroutray.online/) at [ScaleWeb.in](https://scaleweb.in).
