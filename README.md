<div align="center">
  <img src="assets/logo.svg" width="64" height="64" alt="Antigravity Burnline logo" />
  <h1>Antigravity Burnline</h1>
  <p>A tiny local plugin for Google Antigravity that tells you if your 5-hour and weekly quota will last until reset.</p>
  <p><strong>v1.0.3</strong></p>
  <p><a href="https://github.com/adityanroutray/antigravity-burnline/releases/tag/v1.0.3">Download v1.0.3 ZIP</a></p>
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

Antigravity shows raw percentages like `89% left`, which doesn't tell you if you're on pace or draining your week too fast.

Think of it like a **big water tank** (your 7-day weekly limit) and a **small glass** (your rolling 5-hour limit). Refilling the glass doesn't help if the tank runs dry. Burnline tracks both against their reset clocks and puts one calm marker right on your ring or bar.

## Burnline, Liveburn, and Safe speed

| Metric | What it means |
| :--- | :--- |
| **Burnline** | Where you stand vs the reset clock: `Plenty left (X%)`, `X% left`, `On track`, `Fast (X% ahead)`, or `Too fast (X% ahead)`. |
| **Liveburn** | One-word read on your current speed: `Normal`, `Fast`, `Heavy`, `Idle`, `Measuring...`, or `Blocked`. |
| **Safe speed** | How fast you can spend and still make it to reset (`~15.3% / day` for Weekly, `~12% / hr` for 5-Hour). |

## What else is inside

- **Live overlays (optional):** Top-right Title Bar pill and a slim Chat Box strip for `Weekly`, `5-Hour`, `Context`, `Think Time`, `Last Reply`, and `Chat Cost`.
- **Context & Prompt Cache:** Exact token ring, hit rate bar, estimated savings, and your last 5 replies with cost.
- **Usage & Chats:** Activity heatmap, per-model breakdown, and expandable per-chat steps.
- **Customization:** Auto/Light/Dark theme, Rings or Bars anywhere, USD/INR costs, custom refresh interval, and manual update check.

<table>
  <tr>
    <td align="center" valign="top"><img src="assets/screenshots/sidebar-live.png" width="270" alt="Live tab with Context Window and Prompt Cache" /><br /><sub>Live tab</sub></td>
    <td align="center" valign="top"><img src="assets/screenshots/sidebar-usage.png" width="270" alt="Usage tab heatmap and totals" /><br /><sub>Usage tab</sub></td>
    <td align="center" valign="top"><img src="assets/screenshots/sidebar-settings.png" width="270" alt="Settings tab with Appearance, Display, and Overlay controls" /><br /><sub>Settings tab</sub></td>
  </tr>
</table>

## Install

No extra downloads or `npm install` needed. The sidebar works immediately after install; overlays are opt-in via **Settings -> Relaunch** (tested on **macOS** and **Windows**).

### Easiest way

Paste this into your Antigravity chat:

> Install the Antigravity Burnline plugin from https://github.com/adityanroutray/antigravity-burnline

Then open **three dots (`...`) -> Plugins -> Burnline**.

### Manual install

Download the [v1.0.3 ZIP](https://github.com/adityanroutray/antigravity-burnline/releases/tag/v1.0.3) and unzip it into:

- **macOS:** `~/.gemini/config/plugins/`
- **Windows:** `%USERPROFILE%\.gemini\config\plugins\` (no Admin or Developer Mode required)

Make sure the folder inside `plugins\` is named `antigravity-meter` (with `plugin.json` inside it).

```bash
# Optional Git clone on macOS
git clone https://github.com/adityanroutray/antigravity-burnline.git
ln -s "$(pwd)/antigravity-burnline" ~/.gemini/config/plugins/antigravity-meter
```

## Privacy

- All stats stay local (`127.0.0.1` loopback + read-only local DB). Never touches `app.asar`, `config.json`, or your Google auth tokens.
- No tracking, no proxy, no auto-updater. Outbound requests only run when you click **Settings -> Live** (`open.er-api.com` for USD to INR) or **Settings -> Check** (`api.github.com` for latest release).

## What's New

- **v1.0.3:** Header version label, Liveburn renamed to `Normal` / `Fast` / `Heavy`, manual **Updates -> Check** button, **Star on GitHub** footer link, composer-scoped model detection, and Windows font fallbacks.
- **v1.0.2:** Merged PR #1 fixing 24h quota samples, per-model 15-min buckets (IST midnight fix), stale debug port checks, and chat backfill retries.
- **v1.0.1:** Verified Windows support and macOS `~/Applications/Antigravity.app` fallback.

See all releases on [GitHub Releases](https://github.com/adityanroutray/antigravity-burnline/releases).

## Roadmap

- Currently cooking: a standalone **macOS and Windows app** (no debug port needed, stays available alongside a normal Antigravity launch).

## Contact

Questions or feature requests? Reach out at [adityanroutray.online/#contact](https://adityanroutray.online/#contact).

<a href="https://buymeatea.in/adityanroutray"><img src="https://buymeatea.in/api/button?style=clean&size=sm" alt="Buy me a tea" height="20" /></a>

## License

MIT. Built by [Adityan Routray](https://www.adityanroutray.online/) at [ScaleWeb.in](https://scaleweb.in).
