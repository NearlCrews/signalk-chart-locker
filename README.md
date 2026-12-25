# Chart Locker

[![npm version](https://img.shields.io/npm/v/signalk-chart-locker.svg)](https://www.npmjs.com/package/signalk-chart-locker)
[![npm downloads](https://img.shields.io/npm/dm/signalk-chart-locker.svg)](https://www.npmjs.com/package/signalk-chart-locker)
[![CI](https://github.com/NearlCrews/signalk-chart-locker/actions/workflows/ci.yml/badge.svg)](https://github.com/NearlCrews/signalk-chart-locker/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/NearlCrews/signalk-chart-locker#license)
[![node](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-FFDD00?logo=buymeacoffee&logoColor=black)](https://www.buymeacoffee.com/nearlcrews)

A Signal K plugin that runs a Rust container alongside the server to host a shared boat-wide tile
cache and serve local PMTiles charts. When Chart Locker is absent, Binnacle falls back to direct
upstream tile sources.

> The cached tiles and local chart files are advisory. They are not certified for
> safety-of-life navigation: always cross-check against official charts and your primary
> instruments.

## What's new in 0.11.0

- Download, cancel, resume and transfer saved regions from the Signal K panel. View tile ages,
  check database integrity and configure automatic downloads around the boat.
- Use low-data mode on metered connections. Cached charts stay available during provider outages,
  and the panel shows connection failures by source.
- Keep active downloads across compatible settings saves on servers that supply a restart reason.
  The plugin uses the matching `v0.11.0` tilecache image.

See the [0.11.0 changelog](https://github.com/NearlCrews/signalk-chart-locker/blob/main/CHANGELOG.md#v0110).

## What's new in 0.10.0

- **Admin panel polish:** Moves the panel to `signalk-nearlcrews-ui` 0.13.0 with value-based change
  tracking, standalone alert announcements, spoken byte units, and stale-status warnings.
- **Stronger plugin recovery:** Retains scroll-tile retention edits across container restarts,
  applies `signalk-pmtiles-plugin` toggles made during startup, and returns 503 while stopped.
- **Updated tile-cache container:** Rebuilds on Debian 13, reclaims cleared space in large steps,
  checks its control token before reading request bodies, and matches disk-pressure reporting to its
  write gate.

See the [0.10.0 changelog](https://github.com/NearlCrews/signalk-chart-locker/blob/main/CHANGELOG.md#v0100)
for the full list.

## Features

- **Shared boat-wide tile cache:** Fetches and caches raster overlays, the vector basemap, styles,
  glyphs, and sprites once through a managed Rust container (`signalk-container`) so every device
  on the boat shares one offline-ready cache.
- **Saved regions:** Download passage areas in Chart Locker or Binnacle. Pause by cancelling a
  download, then resume with completed tiles still pinned. Export ready regions for offline transfer.
- **Auto-cache around the boat:** Optionally keep a throttled, LRU-bounded tile radius warm around
  the vessel (including antimeridian splits) without evicting pinned regions.
- **Local PMTiles chart provider:** Discovers, validates, and serves MVT, PNG, JPEG, WebP, and AVIF
  `.pmtiles` archives with strong ETags and HTTP Range support, deferring cleanly when
  `signalk-pmtiles-plugin` is enabled.
- **Container update status:** Reports the pinned image's update state in the `signalk-container`
  Container Manager panel (`signalk-container` 1.20.2 or newer), staying honest offline.
- **Operational configuration panel:** Inspect usage, headroom, source health, and chart scans,
  manage scroll retention, and clear unpinned scroll tiles using the theme-aware
  [`signalk-nearlcrews-ui`](https://github.com/NearlCrews/signalk-nearlcrews-ui) panel.

## Screenshots

| Light | Dark | Night red |
| ----- | ---- | --------- |
| ![Light configuration panel](assets/screenshots/config-panel.png) | ![Dark configuration panel](assets/screenshots/config-panel-dark.png) | ![Night-red configuration panel](assets/screenshots/config-panel-night.png) |

## Requirements

- Signal K server >= 2.24.0 (React 19.2 Admin host for the configuration panel).
- Node.js >= 22.
- An Admin browser or WebView supporting CSS `@scope` (Chromium or Edge 124, Firefox 146, or
  Safari 17.5 and newer).
- [signalk-container](https://www.npmjs.com/package/signalk-container) >= 1.20.0 with Podman or
  Docker for tile caching, saved regions, position warming, and reverse geocoding (1.20.2+ for the
  update badge). Local PMTiles serving works without it.
- [Binnacle Chartplotter](https://www.npmjs.com/package/signalk-binnacle) 0.15.4 or newer for
  saved-region recovery and chart-management panels.

On secured Signal K servers 2.31 or newer, read routes accept authenticated `readonly`, `readwrite`,
and administrator users; older secured servers restrict every plugin route to administrators.
Admin operations (saving regions, changing cache settings, reverse geocoding, and editing chart
metadata) always require an administrator session.

## Installation

**From the App Store (recommended).** In the Signal K admin UI, open Apps and Plugins, then
Store, search for Chart Locker, and install. Restart the server when prompted.

**With npm.** Install into the server's home directory and restart Signal K:

```bash
cd ~/.signalk
npm install signalk-chart-locker
```

**From source.** See the
[development guide](https://github.com/NearlCrews/signalk-chart-locker/blob/main/docs/development.md).

## Quick start

1. **Enable Chart Locker** in the Signal K plugin configuration panel and restart if prompted. The
   tilecache container starts automatically with sensible defaults.
2. **Size the cache:** Adjust the 4 to 32 GiB cache cap (and optional saved-regions budget) if
   needed, or point **External cache drive** in Advanced at a mounted absolute host path.
3. **Add local charts:** Drop `.pmtiles` files into `~/.signalk/charts/pmtiles` (or a configured
   relative folder). Chart Locker watches, validates, and registers them automatically.
4. **Save passage areas** in **Saved regions and offline charts**. Select **New region**, enter
   bounds and zoom levels, choose sources and select **Download region**. Check the region is ready
   before leaving coverage. Binnacle also offers these downloads under **Offline charts**.
5. **Limit mobile data** by enabling **Low-data mode** in Advanced. Check source health, tile ages
   and the last successful download in the panel.

For cache policy, external drive permissions, Nominatim privacy, container health checks, and
recovery procedures, see the
[Operations guide](https://github.com/NearlCrews/signalk-chart-locker/blob/main/docs/OPERATIONS.md)
and [HTTP API reference](https://github.com/NearlCrews/signalk-chart-locker/blob/main/docs/API.md).

## Documentation

- [Operations guide](https://github.com/NearlCrews/signalk-chart-locker/blob/main/docs/OPERATIONS.md)
- [HTTP API reference](https://github.com/NearlCrews/signalk-chart-locker/blob/main/docs/API.md)
- [Development guide](https://github.com/NearlCrews/signalk-chart-locker/blob/main/docs/development.md)
- [Dependency and workflow updates](https://github.com/NearlCrews/signalk-chart-locker/blob/main/docs/DEPENDENCY_UPDATES.md)
- [Changelog](https://github.com/NearlCrews/signalk-chart-locker/blob/main/CHANGELOG.md)
- [Contributing](https://github.com/NearlCrews/signalk-chart-locker/blob/main/.github/CONTRIBUTING.md)
- [Security policy](https://github.com/NearlCrews/signalk-chart-locker/blob/main/.github/SECURITY.md)

## License

The Node.js plugin is MIT licensed and the Rust tile-cache workspace is Apache-2.0 licensed. See
[LICENSE](https://github.com/NearlCrews/signalk-chart-locker/blob/main/LICENSE),
[LICENSE-APACHE](https://github.com/NearlCrews/signalk-chart-locker/blob/main/LICENSE-APACHE),
[THIRD_PARTY_NOTICES.md](https://github.com/NearlCrews/signalk-chart-locker/blob/main/THIRD_PARTY_NOTICES.md),
and
[RUST_THIRD_PARTY_LICENSES.md](https://github.com/NearlCrews/signalk-chart-locker/blob/main/RUST_THIRD_PARTY_LICENSES.md).
The software is provided "AS IS", without warranty of any kind.

## Support

Maintained by [Nearl Crews](https://github.com/NearlCrews). Built on
[Signal K](https://signalk.org/),
[signalk-container](https://github.com/dirkwa/signalk-container), and
[signalk-nearlcrews-ui](https://github.com/NearlCrews/signalk-nearlcrews-ui), and paired with
[Binnacle Chartplotter](https://www.npmjs.com/package/signalk-binnacle).

Find this project useful? You can support its continued development by
[buying me a coffee](https://www.buymeacoffee.com/nearlcrews).

- [Report a bug](https://github.com/NearlCrews/signalk-chart-locker/issues/new?template=bug_report.yml)
- [Request a feature](https://github.com/NearlCrews/signalk-chart-locker/issues/new?template=feature_request.yml)
- [Security issues](https://github.com/NearlCrews/signalk-chart-locker/blob/main/.github/SECURITY.md)
