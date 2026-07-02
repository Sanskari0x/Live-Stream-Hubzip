# LiveStream

A production-ready one-to-many live streaming platform. One host broadcasts their camera/mic; up to 40 viewers watch, chat, and join voice.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API + Socket.IO + mediasoup server (port 8080)
- `pnpm --filter @workspace/livestream run dev` — run the frontend (dynamic port)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- Frontend: React 19 + Vite + Tailwind CSS (dark purple theme)
- API: Express 5
- Real-time: Socket.IO
- WebRTC SFU: mediasoup v3 (prebuilt binary, linux-x64)
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

- `lib/api-spec/openapi.yaml` — API contract source of truth (rooms CRUD)
- `lib/api-client-react/src/generated/` — generated React Query hooks
- `lib/api-zod/src/generated/` — generated Zod validation schemas
- `artifacts/api-server/src/lib/roomManager.ts` — in-memory room state + mediasoup workers
- `artifacts/api-server/src/lib/socketServer.ts` — Socket.IO signaling + WebRTC signaling
- `artifacts/api-server/src/routes/rooms.ts` — REST room endpoints
- `artifacts/livestream/src/pages/home.tsx` — landing/go-live page
- `artifacts/livestream/src/pages/live-room.tsx` — host/viewer live room

## Architecture decisions

- **Rooms are in-memory** — no DB needed; room state lives in the Node process. If the server restarts, active rooms are lost (acceptable for live streaming).
- **mediasoup is externalized** from esbuild bundle (`*.node` + `mediasoup` in externals) — it uses a native prebuilt binary downloaded on install.
- **Socket.IO path is `/socket.io`** exposed as a separate proxy path alongside `/api` in artifact.toml.
- **Host is determined by localStorage** (`livestream_host_{roomId}` key) — no server-side auth, simplest viable approach.
- **Local recording only** — viewers use browser MediaRecorder API on the video element; no server-side recording.

## Product

- `/` — Hero landing page. Enter name + title, click "Go Live" to create a room and become the host.
- `/live/{roomId}` — Full immersive stream room. Host sees their camera preview and controls; viewers see the host stream. Real-time text chat, emoji reactions, voice join, share dialog with QR code, local recording.

## User preferences

_Populate as you build — explicit user instructions worth remembering across sessions._

## Gotchas

- `mediasoup` must be in `onlyBuiltDependencies` in `pnpm-workspace.yaml` or its postinstall (prebuilt binary download) won't run.
- `mediasoup` must be in the `external` list in `artifacts/api-server/build.mjs` — it can't be bundled by esbuild.
- `/socket.io` path must be in `artifacts/api-server/.replit-artifact/artifact.toml` paths array for the WebSocket proxy to work.
- Socket.IO server must be attached to the raw Node `http.Server`, not `express()` directly — see `src/index.ts`.
- `RtpCodecCapability` in mediasoup v3 requires `preferredPayloadType` and `rtcpFeedback` fields.

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
