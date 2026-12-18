# adb-workbench-daemon

**Open source repository:** [seba3567/adb.seba3567.cl](https://github.com/seba3567/adb.seba3567.cl) · [MIT License](./LICENSE)

Self-hosted **Android Debug Bridge** daemon built with **Bun** and TypeScript.
Exposes a small HTTP API to inspect devices, run shell commands, list packages/processes, take screenshots, stream logcat and install APKs — plus an optional static frontend server and AOSP catalog endpoint.

This package is **standalone and self-contained**: it has no imports outside `src/`, so it lives in its own open-source repository and can be deployed independently from the personal site frontend.

## Features

- **Device discovery** with explicit transport classification: `usb`, `wireless`, `emulator`, `unknown`.
- **Device info**: `getprop`, battery, storage, display, uptime, with warnings per failed probe.
- **Control endpoints**: shell (argv-safe, never a host shell), reboot, TCP/IP mode, package actions (force-stop, clear, uninstall), APK install.
- **Wireless ADB**: `connect`, `pair`, `disconnect`, `tcpip` with host/port/code validation.
- **Logcat streaming** over chunked `text/plain`, with `X-Accel-Buffering: no`, tag/level/tail filters and concurrent-stream cap.
- **Rust/WASM logcat engine** (`crates/logcat-core`, `no_std`): parsing, ring buffer (4,000 entries), filters, stats and virtualized window pagination run in a WebAssembly sandbox on the client. No remote code is executed.
- **Processes & packages** parsers tolerant to toybox/toolbox variations.
- **Optional AOSP catalog** (`ADB_AOSP_URL`) with durable stale-while-revalidate cache and bundled fallback.
- **Optional static serving** for a built SPA frontend (`ADB_STATIC_DIR`), with precompressed `.br`/`.gz`, ETag/304, cache policy and security headers.
- **Hardened defaults**: control token, loopback-only when tokenless, CSRF origin check, real body-size limits, per-IP rate limit, bounded upstream fetches, short device/version caches (single-flight).

## Requirements

- [Bun](https://bun.sh) >= 1.4
- Android `adb` (platform-tools) available in `PATH`, or `ADB_BIN` pointing to it.
- Optional: a built frontend in `ADB_STATIC_DIR` (e.g. SvelteKit `adapter-static` output).

## Quick start

```sh
git clone https://github.com/seba3567/adb.seba3567.cl.git
cd adb.seba3567.cl
bun install
ADB_ACCESS_TOKEN=change-me bun run src/cli.ts --api-only
```

Or copy `.env.example` to `.env` and run:

```sh
bun run src/cli.ts
```

Check it:

```sh
curl http://127.0.0.1:3002/api/health
curl http://127.0.0.1:3002/api/adb/devices
```

Serve an existing frontend build:

```sh
ADB_STATIC_DIR=./public ADB_ACCESS_TOKEN=change-me bun run src/cli.ts
```

Test with a custom port and no static serving:

```sh
ADB_ACCESS_TOKEN=secret bun run src/cli.ts --api-only --port 3100
```

CLI flags:

| Flag | Description |
| --- | --- |
| `--api-only` | Disable static serving |
| `--static-dir <dir>` | Directory with the built frontend |
| `--port <n>` | TCP port (env `ADB_PORT`) |
| `--host <host>` | Bind address (env `ADB_HOST`) |
| `--version`, `-v` | Print version |
| `--help`, `-h` | Show help |

## Configuration

All settings come from environment variables (see `.env.example`):

| Variable | Default | Description |
| --- | --- | --- |
| `ADB_HOST` | `127.0.0.1` | Bind address. Keep loopback behind a reverse proxy |
| `ADB_PORT` | `3002` | HTTP port |
| `ADB_ACCESS_TOKEN` | empty | Token for control endpoints (`x-adb-token` or `Authorization: Bearer`). **Set it in production** |
| `ADB_PROTECT_READS` | `0` | Require token also for read endpoints (`devices`, `screenshot`, `packages`, `processes`, `logcat`) |
| `ADB_ALLOW_OPEN_CONTROL` | `0` | Allow a non-loopback bind without a token (unsafe; local testing only) |
| `ADB_BIN` | `adb` | Path to the `adb` binary |
| `ADB_STATIC_DIR` | `public` | Static frontend directory |
| `ADB_SPA_FALLBACK` | `404.html` | SPA fallback file inside `ADB_STATIC_DIR` |
| `ADB_API_ONLY` / `ADB_SERVE_STATIC` | `0` / `1` | API-only mode (`--api-only` also works) |
| `ADB_TRUST_PROXY` | `0` | Trust `X-Forwarded-For` / `X-Real-IP` for rate limiting (enable behind nginx/Cloudflare) |
| `ADB_MAX_APK_MB` | `256` | Max APK upload size (1–2048) |
| `ADB_MAX_JSON_KB` | `64` | Max JSON control body (4–1024) |
| `ADB_MAX_OUTPUT_KB` | `256` | Max captured stdout/stderr (16–4096) |
| `ADB_MAX_LOGCAT_STREAMS` | `16` | Max concurrent logcat streams |
| `ADB_RATE_LIMIT_WINDOW_MS` | `60000` | Rate-limit window for `/api/*` |
| `ADB_RATE_LIMIT_MAX` | `180` | Max requests per IP per window (`0` disables) |
| `ADB_DEVICES_TTL_MS` | `750` | `adb devices` short cache TTL (`0` disables) |
| `ADB_VERSION_TTL_MS` | `30000` | `adb version` cache TTL (`0` disables) |
| `ADB_UPLOADS_DIR` | `var/adb-uploads` | Temporary APK uploads (deleted after install) |
| `ADB_CACHE_DIR` | `var/cache` | Durable upstream cache directory |
| `ADB_AOSP_URL` | empty | Optional YAML URL for the AOSP catalog; empty serves `src/data/aosp-fallback.json` |
| `ADB_AOSP_TTL_MS` | `900000` | AOSP catalog cache TTL |
| `ADB_LOG_REQUESTS` | `1` | Log method/path/status/duration (successful health polls are skipped) |
| `ADB_IDLE_TIMEOUT` | `60` | Bun server idle timeout in seconds |

## HTTP API

Base path: `/api/adb`.

### Read endpoints

Public by default; require token when `ADB_PROTECT_READS=1`.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/adb` | Endpoint index + `tokenRequired` |
| `GET` | `/api/adb/health` | `adb` version + device counters |
| `GET` | `/api/adb/auth` | `{ tokenRequired, authorized }` |
| `GET` | `/api/adb/devices` | Devices parsed from `adb devices -l` + `groups` by transport |
| `GET` | `/api/adb/devices/:serial` | Device info (getprop, battery, storage, display, uptime) |
| `GET` | `/api/adb/devices/:serial/screenshot` | PNG via `exec-out screencap -p` |
| `GET` | `/api/adb/devices/:serial/packages?scope=user\|all` | Package list (`pm list packages -f`) |
| `GET` | `/api/adb/devices/:serial/processes` | Processes from `ps -A`, sorted by RSS |
| `GET` | `/api/adb/devices/:serial/logcat?level=&tag=&tail=` | Chunked `text/plain` logcat stream |

### Control endpoints

Require token when `ADB_ACCESS_TOKEN` is configured. Without token they are allowed only for non-cross-origin local requests.

| Method | Path | Body |
| --- | --- | --- |
| `POST` | `/api/adb/devices/:serial/shell` | `{ "command": "getprop" }` |
| `POST` | `/api/adb/devices/:serial/reboot` | `{ "mode": "system"\|"recovery"\|"bootloader" }` |
| `POST` | `/api/adb/devices/:serial/tcpip` | `{ "port": 5555 }` |
| `POST` | `/api/adb/devices/:serial/install` | multipart file field `apk` (or `file`) |
| `POST` | `/api/adb/devices/:serial/packages/action` | `{ "package": "com.foo", "action": "force-stop"\|"clear"\|"uninstall" }` |
| `POST` | `/api/adb/connect` | `{ "host": "192.168.1.20", "port": 5555 }` |
| `POST` | `/api/adb/pair` | `{ "host": "192.168.1.20", "port": 37123, "code": "123456" }` |
| `POST` | `/api/adb/disconnect` | `{ "target"?: "192.168.1.20:5555" }` |

### AOSP catalog

`GET /api/aosp/devices` returns a normalized JSON catalog (`devices` + `_about`). If `ADB_AOSP_URL` is set, the YAML is fetched with a bounded response size, cached in memory/disk with stale-while-revalidate and served with ETag; otherwise the bundled fallback is served.

### Errors

Errors are JSON with stable codes and no internal stack/message leakage:

```json
{ "ok": false, "code": "unauthorized", "message": "Control endpoint requires a valid ADB access token." }
```

## Security model

This daemon can execute shell commands on connected Android devices and install APKs. Treat it as a **privileged local service**, not a public internet API.

- Bind to `127.0.0.1` and expose it through a reverse proxy with TLS + an extra auth layer (Cloudflare Access, nginx basic auth, etc.).
- Always set `ADB_ACCESS_TOKEN` in production. Without it, the daemon refuses to bind to non-loopback interfaces unless `ADB_ALLOW_OPEN_CONTROL=1`.
- Control token comparison is constant-time (`timingSafeEqual`).
- When no token is configured, state-changing requests with a mismatched `Origin` are rejected (CSRF guard).
- `adb` is always spawned with argument arrays — serials, package names, hosts and commands never go through a host shell.
- Serial, package, host, port, pairing code, logcat tag/level and reboot mode are validated before touching `adb`.
- JSON bodies and multipart uploads are capped **while streaming**; oversized requests fail with `413` instead of being buffered whole.
- Per-IP fixed-window rate limiting protects `/api/*`; bounded bucket map prevents unbounded memory growth.
- Concurrency cap for logcat streams; timeouts and output caps on every command; uploaded APKs are deleted in `finally`.
- Upstream catalog fetch has timeout, max response size and conditional ETag requests.
- Static server blocks path traversal, serves precompressed variants with encoding-aware ETags and sets hardened headers.

See [SECURITY.md](./SECURITY.md) for reporting and deployment checklist.

## Logcat Rust/WASM engine (`crates/logcat-core`)

`crates/logcat-core` is the `no_std` Rust engine used by the ADB Workbench logcat UI:

- Reassembles partial lines from raw UTF-8 stream chunks, parses Android `threadtime` lines, appends continuation lines (stack traces), keeps a 4,000-entry fixed ring buffer, applies level/tag/query filters and returns paged JSON with counters/histogram.
- Computes the virtualized window (`render_window`: follow-tail / scroll / overscan / limits) inside Rust; the frontend only supplies the visible row count and draws DOM rows.
- Builds with `opt-level = "z"`, LTO, `strip`, `panic = "abort"` (~12 KB wasm). No heap allocator; state lives in fixed static buffers.
- ABI (no wasm-bindgen): `input_ptr`, `input_cap`, `push_chunk`, `set_filter(min, tagLen, queryLen)` (reads filters from the input buffer, no raw pointers), `render_page`, `render_window`, `clear`, `last_len`, `entry_count`, `memory`.

**Security / execution model:** the WASM module is loaded and executed **client-side inside the browser's WebAssembly sandbox** (`/wasm/logcat_core.wasm` served from the same origin). It does not execute remote code and has no network, filesystem or process access. The daemon only streams `adb logcat` text from localhost over its own API.

```sh
bun run wasm:test   # cargo test del motor
bun run wasm:build  # target wasm32-unknown-unknown (crates/logcat-core)
```

## Performance notes

- `adb version` is cached (single-flight) and `adb devices` has a short TTL with request coalescing; explicit invalidation happens after `connect`, `pair`, `disconnect`, `tcpip`, `reboot` and successful installs.
- Device info probes run in parallel.
- Logcat streams are chunked directly from `adb` stdout with early abort via `AbortSignal`/cancel.
- Static assets support `brotli`/`gzip`, strong ETags and 304 responses; hashed assets are immutable.
- The AOSP catalog is transformed once per upstream refresh, not per request.

## Development

```sh
bun install
bun test          # unit tests: parser, service, HTTP handler, server, static, cache
bun run check     # tsgo typecheck
bun run lint      # biome
```

Tests use a fake `AdbRunner`; no real device is required.

## Docker

```sh
docker build -t adb-daemon .
docker run --rm -p 3002:3002 \
  -e ADB_ACCESS_TOKEN=change-me \
  -v /path/to/frontend-build:/app/public:ro \
  adb-daemon
```

The image installs `adb` and runs as the non-root `bun` user. Remember: the official `adb server` starts inside the container, so USB devices require passing `/dev/bus/usb` (or use wireless ADB). The container refuses to start on `0.0.0.0` without `ADB_ACCESS_TOKEN`.

## nginx example

```nginx
server {
    listen 127.0.0.1:18081;
    server_name adb.example.com;

    client_max_body_size 260m;

    location /api/adb/devices/ {
        proxy_pass http://127.0.0.1:3002;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 1h;
    }

    location / {
        proxy_pass http://127.0.0.1:3002;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Set `ADB_TRUST_PROXY=1` when behind this proxy so rate limiting uses the client IP.

## Library usage

```ts
import { createAdbServer } from './src/server.ts';

const server = createAdbServer({
	port: 3002,
	host: '127.0.0.1',
	token: process.env.ADB_ACCESS_TOKEN,
	apiOnly: true,
});
console.log(`listening on ${server.port}`);
```

The domain layer (`createAdbService`, `createAdbHandler`) is exported from `./src/index.ts`.

## License

[MIT](./LICENSE)
