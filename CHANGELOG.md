# Changelog

All notable changes to this project are documented here. Versions follow
[Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-07

- Single version source: the MCP `serverInfo` version and the HTTP
  `User-Agent` are now read from `package.json` via `server/version.mjs`
  instead of hardcoded `0.1.0` strings.
- Aligned `plugin.json`, `.cursor-plugin/plugin.json`, and
  `.cursor-plugin/marketplace.json` to `1.0.0`.

[1.0.0]: https://github.com/albertklein/carddav-plugin/releases/tag/v1.0.0
