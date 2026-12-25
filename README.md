# Chart Locker

[![npm version](https://img.shields.io/npm/v/signalk-chart-locker.svg)](https://www.npmjs.com/package/signalk-chart-locker)
[![npm downloads](https://img.shields.io/npm/dm/signalk-chart-locker.svg)](https://www.npmjs.com/package/signalk-chart-locker)
[![CI](https://github.com/NearlCrews/signalk-chart-locker/actions/workflows/ci.yml/badge.svg)](https://github.com/NearlCrews/signalk-chart-locker/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/NearlCrews/signalk-chart-locker#license)
[![node](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-FFDD00?logo=buymeacoffee&logoColor=black)](https://www.buymeacoffee.com/nearlcrews)

Save charts for offline use and share one cache across the boat. Chart Locker
serves map tiles and local PMTiles files from your [Signal K](https://signalk.org/)
server to [Binnacle](https://github.com/NearlCrews/signalk-binnacle).

> Cached tiles and local charts are advisory and are not certified for
> safety-of-life navigation. Check official charts and your primary instruments.

## What's new in 0.11.0

- **Resume a download.** Cancel a region and pick up later without losing
  the tiles already saved. Transfer ready regions between systems.
- **Limit mobile data.** Turn on low-data mode for metered connections.
- **Check coverage.** Inspect tile ages, database integrity, and connection
  failures by source in the panel.

[Release notes for 0.11.0](https://github.com/NearlCrews/signalk-chart-locker/blob/main/CHANGELOG.md#v0110) · [Full changelog](https://github.com/NearlCrews/signalk-chart-locker/blob/main/CHANGELOG.md)

## Features

- Save an entire passage area or automatically cache tiles around the boat.
- Share cached charts across devices, even during an upstream outage.
- Serve local `.pmtiles` archives without running a cache container.
- Check free space and remove unpinned tiles without clearing saved regions.

## Screenshots

| Light | Dark | Night |
| :---: | :---: | :---: |
| ![Cache settings in the light theme](assets/screenshots/config-panel.png) | ![Chart Locker controls in the dark theme](assets/screenshots/config-panel-dark.png) | ![Cache panel with red night lighting](assets/screenshots/config-panel-night.png) |

## Requirements

- Signal K server 2.24.0+ and Node.js 22+. Use Chromium or Edge 124+,
  Firefox 146+, or Safari 17.5+ for the panel.
- For caching, install [signalk-container](https://www.npmjs.com/package/signalk-container)
  1.20.0+ with Podman or Docker. Use Binnacle 0.15.4+ for chart management.
- On secured servers, use an administrator account to manage regions.
  Before Signal K 2.31, even read access requires an administrator.

## Installation

In the Signal K admin UI, open the **App Store**, search for **Chart Locker**,
and install the plugin. Restart Signal K if prompted.

To install with npm, run these commands and restart Signal K.

```bash
cd ~/.signalk
npm install signalk-chart-locker
```

## Quick start

1. Enable **Chart Locker** in the plugin settings. For local charts, put
   `.pmtiles` files in `~/.signalk/charts/pmtiles`.
2. For offline downloads, check the cache limit and available disk space.
   Open **Saved regions and offline charts** and choose **New region**.
3. Set the bounds, zoom levels, and sources. Select **Download region**.
4. Wait for the region to show as ready and check it in Binnacle before
   leaving coverage.

## Documentation

- [Storage, downloads, and recovery](https://github.com/NearlCrews/signalk-chart-locker/blob/main/docs/OPERATIONS.md)
- [HTTP API](https://github.com/NearlCrews/signalk-chart-locker/blob/main/docs/API.md)
- [Development](https://github.com/NearlCrews/signalk-chart-locker/blob/main/docs/development.md)
- [All guides](https://github.com/NearlCrews/signalk-chart-locker/blob/main/docs/README.md)

## License

[MIT plugin](https://github.com/NearlCrews/signalk-chart-locker/blob/main/LICENSE) · [Apache-2.0 tile cache](https://github.com/NearlCrews/signalk-chart-locker/blob/main/LICENSE-APACHE) · [Panel notices](https://github.com/NearlCrews/signalk-chart-locker/blob/main/THIRD_PARTY_NOTICES.md) · [Rust licenses](https://github.com/NearlCrews/signalk-chart-locker/blob/main/RUST_THIRD_PARTY_LICENSES.md)

## Support

[Report a bug](https://github.com/NearlCrews/signalk-chart-locker/issues/new?template=bug_report.yml) · [Request a feature](https://github.com/NearlCrews/signalk-chart-locker/issues/new?template=feature_request.yml) · [Security policy](https://github.com/NearlCrews/signalk-chart-locker/blob/main/.github/SECURITY.md)
