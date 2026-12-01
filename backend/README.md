# GoogleTV-Web Cloud Runtime (experimental)

This service is the first server-side Android runtime integration. It is separate from the Vite frontend and must run on a Linux host with Docker Engine, ADB, and a kernel configured for Redroid's binder devices.

## What it does

- Creates one Redroid Android 14 container per session.
- Gives each session a dedicated Docker volume mounted at `/data`, retained after session stop.
- Boots in 1920×1080 landscape mode at 30 FPS, with configurable CPU and memory limits.
- Waits for Android boot completion before reporting a session as ready.
- Installs uploaded APK files through ADB.
- Sends Android key events and returns screenshots.
- Exposes a low-rate PNG-over-WebSocket preview for integration testing.

## Important limitations

- This is **Android 14 via Redroid**, not a Google-certified Google TV image. A TV launcher can be installed as an APK, but Google TV branding, Play Store, Play Services, DRM, and certification are not included.
- Redroid requires a compatible Linux kernel and binder support. A Docker socket alone is not sufficient. Host setup varies; verify `/dev/binder`, `/dev/hwbinder`, and `/dev/vndbinder` (or the host's binderfs equivalents) before deployment.
- The initial screen transport is a 1 FPS PNG preview, not production video streaming. WebRTC/H.264 and audio are follow-up work.
- The initial API uses one shared private-beta bearer token. It is not multi-user authentication. Do not expose it in browser JavaScript.
- Session metadata is currently in memory. Android data lives in named Docker volumes, but sessions are not automatically reattached after a backend restart.
- This runtime cannot run on Vercel serverless functions. Deploy it to a persistent Linux Docker host with adequate RAM/CPU and binder support.
- No free hosting provider is guaranteed to supply the required kernel features or persistent resources.

## Host prerequisites

1. Linux x86_64 host with Docker Engine and the Redroid-compatible binder kernel modules/devices. On Ubuntu/Debian, Redroid documents installing `linux-modules-extra-$(uname -r)` and loading `binder_linux` with `devices="binder,hwbinder,vndbinder"`; Android 14 uses memfd and does not normally need legacy ashmem.
2. Docker CLI and ADB installed on the backend host.
3. Network access to pull the configured Redroid image.
4. Budget roughly 3 GB memory and 2 CPU cores per instance with the current defaults, plus host overhead and disk. Increase only after measuring the host.

The service invokes the host `docker` and `adb` commands. The included Compose file uses host networking and mounts the Docker socket so ADB can reach the loopback-only published Android port. The Docker socket grants root-equivalent control of the host: keep the API private behind a firewall/reverse proxy and never publish the Docker socket or Android ADB ports to the public internet.

## Run

```sh
cd backend
cp .env.example .env
# Set GTV_API_TOKEN to a random secret in the process environment.
npm install
GTV_API_TOKEN='use-a-long-random-secret' npm start

# Or, after editing .env with your secret:
docker compose -f compose.yaml up -d --build
```

Health check: `GET /health`

Authenticated API (header `Authorization: Bearer <token>`):

- `POST /api/sessions` — create Android session.
- `GET /api/sessions` — list sessions for the private-beta token.
- `GET /api/sessions/:id` — inspect a session.
- `POST /api/sessions/:id/stop` — stop the Android container while preserving its data.
- `POST /api/sessions/:id/start` — resume the same container and data.
- `DELETE /api/sessions/:id` — permanently delete the container and its data volume.
- `POST /api/sessions/:id/keys` — JSON body `{"keyCode":19}`.
- `POST /api/sessions/:id/apks` — multipart form field `file`, APK only.
- `GET /api/sessions/:id/screenshot` — PNG screenshot.
- `ws://host/api/sessions/:id/screen?token=<token>` — low-rate PNG frames (use WSS behind TLS).

Android key codes: Home 3, Back 4, Up 19, Down 20, Left 21, Right 22, Enter 23, Volume Up 24, Volume Down 25, Power 26, Menu 82.

## Production blockers before public launch

Implement real user authentication and per-user quotas, durable session metadata, cleanup/recovery workers, TLS, rate limits, APK malware scanning, WebRTC video/audio, resource accounting, and a tested host bootstrap for binder. Do not expose this private-beta service publicly until those controls are complete.
