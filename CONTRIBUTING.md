# Contributing

Thanks for helping improve **adb-workbench-daemon**.

## Development setup

Requirements: [Bun](https://bun.sh) >= 1.4, Android `adb` (platform-tools) for manual tests, and optionally Rust + `wasm32-unknown-unknown` for the logcat engine.

```sh
bun install --frozen-lockfile
bun run check          # tsgo + biome
bun test               # daemon tests (fake AdbRunner, no device needed)
bun run wasm:test      # cargo test (Rust engine)
bun run wasm:fmt       # cargo fmt --check
bun run wasm:clippy    # cargo clippy -D warnings
```

## Guidelines

- Keep the daemon **standalone**: no imports outside this package. `src/isolation.test.ts` enforces it.
- All device I/O goes through `AdbRunner` and the service layer. Validate serials, packages, hosts, ports, pairing codes, logcat tags and languages before spawning `adb`. Never pass a shell string to the host shell.
- Do not weaken the security defaults: loopback-only when tokenless, constant-time token comparison, body/upload limits while streaming, per-IP rate limiting, failed-auth limiter, `ADB_READ_ONLY`.
- Any new endpoint or response field must be reflected in `api.schema.json`, `src/types.ts` and the frontend contract test.
- Add tests for behavior changes. Use a fake runner; tests must not require a real phone.
- Rust changes must pass `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings`. Avoid re-introducing allocators/heap in `logcat-core`; the WASM is `no_std`.
- Keep commits focused and describe the user-visible change.

## Reporting security issues

Do not open a public issue. Follow [SECURITY.md](./SECURITY.md).
