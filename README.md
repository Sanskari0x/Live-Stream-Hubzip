# LiveStream Hub

A one-to-many live streaming platform. One host broadcasts camera/mic via WebRTC;
up to 40 viewers watch, chat, react, and can join voice chat.

## Stack

- **Monorepo**: pnpm workspaces, Node.js 24, TypeScript 5.9
- **Frontend** (`artifacts/livestream`): React 19 + Vite + Tailwind CSS v4 (CSS-based
  config via `@tailwindcss/vite` — there is no `tailwind.config.js`; theme tokens live
  in `src/index.css`)
- **API** (`artifacts/api-server`): Express 5 + Socket.IO (signaling) + mediasoup v3
  (WebRTC SFU)
- **Shared libs** (`lib/*`): OpenAPI spec, generated Zod schemas, generated React Query
  hooks, Drizzle ORM/DB package
- **Package manager**: pnpm (this repo intentionally has no `package-lock.json` —
  `pnpm-lock.yaml` at the repo root is the single lockfile for the whole workspace)

## Getting started

```bash
pnpm install
pnpm run typecheck
pnpm --filter @workspace/api-server run dev     # API + Socket.IO + mediasoup, port 8080
pnpm --filter @workspace/livestream run dev     # frontend, dynamic port
```

## Required environment variables (API server)

See `artifacts/api-server/.env.example` for the full list with explanations. In short:

| Variable | Required | Purpose |
|---|---|---|
| `PORT` | yes | Port the API/Socket.IO server listens on |
| `MEDIASOUP_ANNOUNCED_IP` | strongly recommended | Public IP/hostname announced in WebRTC ICE candidates. **Without this set correctly (and without the corresponding UDP/TCP port range being reachable), viewers will see a black screen** even though signaling succeeds. |
| `MEDIASOUP_LISTEN_IP` | no (default `0.0.0.0`) | Local interface mediasoup's WebRTC transports bind to |
| `PUBLIC_URL` | no | Used to build shareable room links; falls back to the request's own host |
| `LOG_LEVEL` | no (default `info`) | Pino log level |

## Deployment note

mediasoup requires **direct UDP (and TCP-fallback) reachability** on the port range
configured by `rtcMinPort`/`rtcMaxPort` in `artifacts/api-server/src/lib/roomManager.ts`
(`40000–49999` by default) — this is separate from, and in addition to, the HTTP/WebSocket
port used for signaling. Platforms that only proxy a single HTTP(S) port (e.g. Replit
Autoscale/Reserved VM) cannot expose this range, and streaming will not work end-to-end
on them even though every signaling step (Socket.IO, transport/producer/consumer
creation) succeeds. For production, deploy `artifacts/api-server` on a host that gives
you a dedicated public IP and firewall control (a standard VPS/cloud VM), set
`MEDIASOUP_ANNOUNCED_IP` to that IP, and open the configured UDP/TCP port range. The
frontend (`artifacts/livestream`) has no such constraint and can be hosted anywhere that
serves static files.

## Where things live

- `lib/api-spec/openapi.yaml` — API contract source of truth (rooms CRUD)
- `lib/api-client-react/src/generated/` — generated React Query hooks
- `lib/api-zod/src/generated/` — generated Zod validation schemas
- `artifacts/api-server/src/lib/roomManager.ts` — in-memory room state + mediasoup worker/transport config
- `artifacts/api-server/src/lib/socketServer.ts` — Socket.IO signaling + WebRTC signaling
- `artifacts/api-server/src/routes/rooms.ts` — REST room endpoints
- `artifacts/livestream/src/pages/home.tsx` — landing/go-live page
- `artifacts/livestream/src/pages/live-room.tsx` — host/viewer live room (video, chat, voice chat, recording)

## Product

- `/` — Landing page. Enter name + title, click "Go Live" to create a room and become the host.
- `/live/{roomId}` — Full immersive stream room. Host sees their camera preview and
  controls (mic, camera, front/back camera switch, record, share, end live); viewers see
  the host stream and can chat, react with emoji, join voice chat, record locally, and
  go fullscreen.

See `replit.md` for additional architecture decisions and Replit-specific deployment
gotchas.
