# Codex++ Ratelimit Indicator

Shows Codex app rate-limit usage as compact progress indicators.

The tweak queries Codex's authenticated `/wham/usage` app-server endpoint through
Codex's existing view fetch bridge. It displays the 5h and 7d remaining limits,
their compact progress bars, and reset countdowns such as `R: 4h 12m` or
`R: 6d 18h`.

It falls back to standard `x-ratelimit-*` response headers when available.

## Install

Install this repository as a Codex++ tweak:

```sh
codex-plusplus tweak install yyyywaiwai/codex-plusplus-ratelimit-indicator
```

## Development

```sh
node /path/to/codex-plusplus/packages/installer/dist/cli.js validate-tweak .
node /path/to/codex-plusplus/packages/installer/dist/cli.js dev . --replace
```
