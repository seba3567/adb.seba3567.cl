# Security policy

`adb-workbench-daemon` is a privileged local service: it can run shell
commands on connected Android devices, reboot them, install APKs and stream
logcat. It is designed to be reachable only from localhost or through a
reverse proxy with TLS and authentication.

## Reporting a vulnerability

Please do **not** open a public issue for security bugs. Use GitHub's
**Security → Report a vulnerability** (private vulnerability reporting) on the
repository, or contact the maintainer privately. Include:

- affected version/commit,
- reproduction steps or proof of concept,
- impact (e.g. auth bypass, RCE on host, DoS, information leak).

## Deployment checklist

- [ ] Keep `ADB_HOST=127.0.0.1` and put nginx/Caddy/Cloudflare in front.
- [ ] Set a long random `ADB_ACCESS_TOKEN` (at least 32 bytes of entropy).
- [ ] Enable TLS at the edge; never expose plain HTTP to the internet.
- [ ] Consider `ADB_PROTECT_READS=1` if screenshots/devices/logs are sensitive.
- [ ] Set `ADB_TRUST_PROXY=1` only behind a reverse proxy that overwrites `X-Forwarded-For`.
- [ ] Keep Bun and the `adb` platform-tools patched.
- [ ] Run the daemon as an unprivileged user; limit filesystem access to its runtime directories.
- [ ] Review rate-limit and upload caps for your traffic (`ADB_RATE_LIMIT_MAX`, `ADB_MAX_APK_MB`).

## Built-in protections

- Loopback-only default; refuses non-loopback bind without token unless `ADB_ALLOW_OPEN_CONTROL=1`.
- Control endpoints require `x-adb-token` or `Authorization: Bearer`; constant-time comparison.
- CSRF origin check on tokenless local control requests.
- Streaming body caps for JSON (`ADB_MAX_JSON_KB`) and multipart APK uploads (`ADB_MAX_APK_MB`).
- Per-IP rate limiting with bounded memory.
- Concurrency cap and timeouts for `adb` subprocesses.
- No host shell: `Bun.spawn` always receives argument arrays.
- Path traversal guard and hardened headers on the static server.
- Upstream fetch timeout + response size cap; errors never leak internal messages to clients.
