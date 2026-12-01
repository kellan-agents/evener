# websnap — web screenshot and PDF service

Websnap is a small HTTP service that screenshots web pages and prints them
to PDF, at desktop defaults or with real device emulation (named Playwright
presets or a custom viewport). It exists for workflows that need to *see* a
rendered page but cannot run a browser themselves: AI coding agents on
browserless machines, CI pipelines checking layout regressions, chatops
commands that answer with an image. Layout truth lives in the rendered
page, not in the source — a button hidden by a responsive rule passes every
structural check of the HTML/CSS and still ships invisible on phones. You
`curl` a URL, save the PNG, and look at it (a vision model, a teammate, a
diff tool).

Design record: [`docs/design.md`](docs/design.md). An agent-facing usage
skill lives in [`skill/SKILL.md`](skill/SKILL.md).

## Setup

Requires Node ≥ 22.

```bash
npm ci
npx playwright install chromium   # ~150 MB, once
```

For a dev/test host that must stay browser-free, the unit tests run without
one: `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci && npm test`. The
browser-gated end-to-end tests skip with a printed reason there and run
where a Chromium is installed.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Listen port. |
| `WEBSNAP_TOKEN` | — | **Required.** Bearer token clients must present; the service refuses to start without it, so it never runs open. Generate one with `openssl rand -hex 32` and distribute it via an env file or secret store — never paste tokens into command lines, transcripts, or logs. |
| `ALLOW_PRIVATE_ADDRESSES` | unset (`false`) | Set to `true` to allow private/LAN/link-local targets (e.g. internal dev servers). Loopback is never allowed, regardless of this flag. |

Start: `WEBSNAP_TOKEN=<token> node src/main.js`

**TLS:** the service speaks plain HTTP. Terminate TLS in front of it
(reverse proxy, load balancer, platform router) — the bearer token must
never cross an unencrypted hop.

## Endpoints

Every route requires `Authorization: Bearer $WEBSNAP_TOKEN`. Assume
`export WEBSNAP_URL=http://your-host:8080` below.

### `POST /screenshot`

Body: `{url (required, http/https), device? | viewport?, full_page?, selector?,
dark_mode?, wait_until? ("load"|"domcontentloaded"|"networkidle", default
"load"), timeout_ms? (default 30000, max 120000), format? ("png"|"jpeg",
default "png"), quality? (jpeg only, default 80), console? (bool)}`.
`device` and `viewport` are mutually exclusive; so are `selector` and
`full_page`. Errors are JSON `{error, detail}`: 400 validation, 401 token,
404 selector not found, 413 body over 16 KB, 499 job cancelled (client
disconnected), 502 navigation failure, 503 queue full, 504 job exceeded
`timeout_ms`. `timeout_ms` bounds the **entire job** — navigation, selector
wait, and capture — not just the initial load. One page renders at a time;
the queue holds 8 requests *including* the running one, so 7 can be waiting
before the 503s start.

Minimal:

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/"}' \
  "$WEBSNAP_URL/screenshot" -o shot.png
```

Named device preset (see `GET /devices` for names) — this is where
responsive bugs hide:

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/", "device": "iPhone 15"}' \
  "$WEBSNAP_URL/screenshot" -o shot-mobile.png
```

Custom viewport with dark mode (use a custom width at a breakpoint edge,
e.g. 479 and 480, to check both sides of a media query):

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/", "viewport": {"width": 390, "height": 844, "device_scale_factor": 3, "mobile": true, "touch": true}, "dark_mode": true}' \
  "$WEBSNAP_URL/screenshot" -o shot-dark.png
```

Console capture — JSON with base64 image, console log, page errors, final
URL, elapsed ms (decode the image with `base64 -d`):

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/", "console": true}' \
  "$WEBSNAP_URL/screenshot" -o shot-with-console.json
```

### `POST /pdf`

Body: `{url, format? (Letter|Legal|Tabloid|Ledger|A0–A5, default A4),
print_background? (default true), timeout_ms?}` → PDF bytes. No
`device`/`viewport` on `/pdf`: Playwright's PDF layout renders at print
media and paper size, so emulation would be a silent no-op — the parameters
are absent rather than decorative.

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/"}' \
  "$WEBSNAP_URL/pdf" -o page.pdf
```

### `GET /health`

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" "$WEBSNAP_URL/health"
# {"ok":true,"chromium":"131.0.6778.108"}
```

### `GET /devices`

The device preset list (name, viewport, DPR, mobile, touch, user agent):

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" "$WEBSNAP_URL/devices"
```

## Deployment

Docker (the Playwright base image ships a matching Chromium):

```bash
docker build -t websnap .
# The Chromium sandbox needs user namespaces, which Docker's default
# seccomp profile blocks — without this the container exits at launch.
curl -sSLO https://raw.githubusercontent.com/microsoft/playwright/v1.65.1/utils/docker/seccomp_profile.json
docker run --rm -p 8080:8080 --security-opt seccomp=seccomp_profile.json \
  -e WEBSNAP_TOKEN=$(openssl rand -hex 32) websnap
```

Bare metal / VM: `npm ci`, `npx playwright install chromium --with-deps`,
then run `node src/main.js` under any supervisor (systemd unit, `docker
compose`, platform service) with `WEBSNAP_TOKEN` in its environment.
Put TLS and optionally rate limiting in front of it; the service itself
trusts the network it sits on apart from the token.

## First-call smoke check

After deploy: `GET /health` must answer `{"ok": true, ...}` (auth included),
then take one real screenshot and check the file starts with the PNG magic:

```bash
curl -sS -H "Authorization: Bearer $WEBSNAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/"}' \
  "$WEBSNAP_URL/screenshot" -o /tmp/smoke.png
head -c8 /tmp/smoke.png | od -An -tx1   # expect: 89 50 4e 47 0d 0a 1a 0a
```

## Testing

`npm test` runs everywhere: unit tests need no browser and no network
beyond loopback. Browser-gated end-to-end tests (real Playwright against a
local fixture page, including a redirect that must be refused) run on
hosts with a usable Chromium and skip with a printed reason where none is
installed. CI (`.github/workflows/ci.yml`) installs Chromium so the whole
suite runs on every push.

## Security posture

Websnap renders pages you don't control, so the threat to model is **the
pages being rendered**, not only the caller holding the token: a rendered
page can try timed navigations, popups, auto-submitted forms, and redirect
chains toward internal addresses. The defenses below are aimed at that.

- The token is required on every route; a missing `WEBSNAP_TOKEN` at launch
  means the process refuses to start, so it never runs open.
- **In-process egress proxy:** with a policy wired (the default `main.js`
  does), every HTTP(S) request any page issues — main-frame navigations,
  every redirect hop, popups, form posts, subresources — is fetched by the
  service itself, and only after its target URL passes the address policy.
  Blocked targets are never contacted, open versus closed ports on them are
  indistinguishable (no internal port-scanning oracle), and the rendered URL
  is re-checked before any bytes are returned. Redirect chains are followed
  inside the proxy (capped at 10 hops, RFC 7231 method handling so POSTs
  never double-fire). One browser-driven channel sits outside this: WebRTC
  UDP, which never enters the HTTP layer — websnap launches Chromium with
  `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` so WebRTC
  cannot send UDP at all (a regression test asserts a loopback STUN listener
  receives zero packets). That is a launch flag, not the proxy; do not build
  a stronger claim on it.
- **Loopback is never allowed for HTTP(S) egress, in any spelling.**
  `127.0.0.0/8`, `::1`, `0.0.0.0/8`, `localhost` and every `*.localhost` /
  trailing-dot form (which Chromium itself resolves to loopback, RFC 6761),
  and every IPv6 spelling that embeds a private or loopback v4 (v4-mapped,
  deprecated v4-compatible, 6to4, NAT64) are refused regardless of
  configuration. Unresolvable names fail closed. `ALLOW_PRIVATE_ADDRESSES=true`
  lifts exactly the private LAN and link-local ranges — needed to screenshot
  internal dev servers — never loopback. **Read the allowPrivate warning
  under "What this is not" before enabling it.**
- **The Chromium sandbox is on** (`chromiumSandbox: true`; Playwright's
  default is an unsandboxed browser), popups are closed as they open, a dead
  browser is relaunched automatically, and `timeout_ms` bounds the entire
  job with a hard deadline that also cancels work when the client
  disconnects. Render memory is capped by device-pixel and full-page
  budgets. The Dockerfile pins the base image by digest and runs as a
  non-root user.
- **What this is not:** a hard network isolation guarantee. A DNS answer can
  still change between the proxy's policy check and its own fetch (both go
  through the host resolver, so the window is in-process and tiny, but not
  zero); CORS preflight OPTIONS requests never leave the browser while
  route interception is active (Playwright answers them locally), so
  non-simple cross-site requests — DELETEs, PUTs, JSON POSTs — reach servers
  unpreflighted; responses with no declared `Content-Length` are not
  size-capped; there is no auth rate limiting; and `/health` reports the
  exact Chromium version to token holders.

  **If you set `ALLOW_PRIVATE_ADDRESSES=true`, assume any page you render
  can write to your LAN.** The flag lifts the refusal on private ranges, and
  the preflight residual above removes the browser's own cross-site-write
  guard from the picture: a rendered page can issue DELETE/PUT/JSON-POST
  requests to LAN services that rely on CORS preflight to block cross-site
  writes. Only enable it on networks where the websnap host is already
  trusted to talk to every service, and never rely on preflight as your
  only protection there.

  **For a hard guarantee, run websnap on a network where internal
  addresses aren't routable, or behind a dedicated egress-filtering proxy
  that resolves, checks, and connects to the checked IP** (Stripe's
  Smokescreen is the reference design). Do not expose the service to an
  untrusted network, and terminate TLS in front of it.

## License

MIT — see [LICENSE](LICENSE).
