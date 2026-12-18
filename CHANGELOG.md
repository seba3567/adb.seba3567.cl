# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [0.3.0] - 2026-12-18

### Added

- Branding detection (`branding`) and bootloader state (`bootloader`, `aospUnlocked`) in `DeviceInfo`, parsed from `ro.product.*` and verified-boot props.
- Backup endpoint: `POST /api/adb/devices/:serial/backup` with `kind: apps | system | config` (`.ab` via `adb backup` or `.json.gz` configuration export).
- `ADB_READ_ONLY=1` read-only mode for the service layer and HTTP API.
- Streaming multipart APK upload: the file part is written directly to disk with a hard cap.
- Global `adb` command semaphore (`ADB_MAX_CONCURRENT_COMMANDS`).
- Short-TTL caches with single-flight for device info, packages and processes (`ADB_INFO_TTL_MS`, `ADB_QUERY_TTL_MS`).
- Separate failed-auth rate limiter (`ADB_AUTH_FAIL_MAX`), request IDs (`X-Request-Id`) and audit logs for control requests.
- Stale upload/backup temp-file cleanup on startup.
- Rust/WASM engine: binary `LGCB` v1 ABI (`render_window_bin`, `render_page_bin`), cached filter-match index, property test for random/UTF-8-invalid input.
- Published API schema (`api.schema.json`), Dependabot config, issue/PR templates, contribution guide, code of conduct and compose example.

### Changed

- `install` no longer buffers the whole APK in memory through `req.formData()`.
- Control methods reject with `403 read_only` when read-only mode is enabled.
- CI pins actions by commit, enforces least privilege, runs `bun audit`, `cargo fmt --check`, `cargo clippy -D warnings`, Rust tests and the WASM build.

## [0.2.0] - 2026-12-18

### Added

- Rust/WASM logcat engine (`crates/logcat-core`, `no_std`) with parsing, 4,000-entry ring buffer, filters, stats, virtualized window and JSON output.
- Device/version caches and logcat concurrent-stream cap.

## [0.1.0] - 2026-12-18

### Added

- Initial open-source release: Bun daemon with `/api/adb/*` (devices, info, screenshot, packages, processes, logcat, shell, reboot, install, wireless) and optional static serving.
