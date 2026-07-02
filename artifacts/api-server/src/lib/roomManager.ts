import * as mediasoup from "mediasoup";
import { v4 as uuidv4 } from "uuid";
import { logger } from "./logger";

export interface Viewer {
  peerId: string;
  username: string;
  socketId: string;
  isMuted: boolean;
  consumerTransport?: mediasoup.types.WebRtcTransport;
  consumers: Map<string, mediasoup.types.Consumer>; // consumerId → Consumer
  producerTransport?: mediasoup.types.WebRtcTransport;
  producer?: mediasoup.types.Producer;
}

export interface Room {
  id: string;
  hostName: string;
  title: string;
  hostSocketId: string;
  hostPeerId: string;
  hostSecret: string;        // one-time token given only to the host on room creation
  isLive: boolean;
  createdAt: string;
  viewers: Map<string, Viewer>;
  router: mediasoup.types.Router;
  hostVideoProducer?: mediasoup.types.Producer;
  hostAudioProducer?: mediasoup.types.Producer;
  hostTransport?: mediasoup.types.WebRtcTransport;
  /** Dedicated recv transport the host uses to LISTEN to viewers who joined voice chat. */
  hostConsumerTransport?: mediasoup.types.WebRtcTransport;
}

const MAX_VIEWERS = 40;
const rooms = new Map<string, Room>();
let mediasoupWorker: mediasoup.types.Worker | null = null;

const mediaCodecs = [
  {
    kind: "audio" as const,
    mimeType: "audio/opus",
    clockRate: 48000,
    channels: 2,
    preferredPayloadType: 111,
    rtcpFeedback: [],
    parameters: {},
  },
  {
    kind: "video" as const,
    mimeType: "video/VP8",
    clockRate: 90000,
    preferredPayloadType: 96,
    rtcpFeedback: [],
    parameters: {
      "x-google-start-bitrate": 1000,
    },
  },
  {
    kind: "video" as const,
    mimeType: "video/VP9",
    clockRate: 90000,
    preferredPayloadType: 98,
    rtcpFeedback: [],
    parameters: {
      "profile-id": 2,
      "x-google-start-bitrate": 1000,
    },
  },
  {
    kind: "video" as const,
    mimeType: "video/H264",
    clockRate: 90000,
    preferredPayloadType: 102,
    rtcpFeedback: [],
    parameters: {
      "packetization-mode": 1,
      "profile-level-id": "4d0032",
      "level-asymmetry-allowed": 1,
      "x-google-start-bitrate": 1000,
    },
  },
] satisfies mediasoup.types.RtpCodecCapability[];

/** Resolved once at startup — either from env or auto-detected public IP. */
let announcedIp: string | undefined;

async function resolveAnnouncedIp(): Promise<string | undefined> {
  if (process.env.MEDIASOUP_ANNOUNCED_IP) {
    logger.info(
      { ip: process.env.MEDIASOUP_ANNOUNCED_IP },
      "Using MEDIASOUP_ANNOUNCED_IP from environment"
    );
    return process.env.MEDIASOUP_ANNOUNCED_IP;
  }

  // Without an announced address, mediasoup announces the machine's local/container IP
  // in its ICE candidates. Remote peers (viewers) can never reach that address, so DTLS/ICE
  // silently fails to establish real media flow — this is the classic "black screen despite
  // everything looking fine in the logs" bug. Auto-detect the public IP as a best-effort
  // fallback so the app works out of the box in cloud/NAT environments.
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch("https://api.ipify.org?format=json", {
      signal: controller.signal,
    });
    clearTimeout(timeout);
    const data = (await res.json()) as { ip?: string };
    if (data.ip) {
      logger.warn(
        { ip: data.ip },
        "MEDIASOUP_ANNOUNCED_IP not set — auto-detected public IP and using it as the WebRTC announced address. " +
          "Set MEDIASOUP_ANNOUNCED_IP explicitly for reliable production behavior."
      );
      return data.ip;
    }
  } catch (err) {
    logger.error(
      { err },
      "Failed to auto-detect public IP. MEDIASOUP_ANNOUNCED_IP is not set — " +
        "viewers will very likely see a black screen because ICE candidates will announce an " +
        "unreachable private address. Set MEDIASOUP_ANNOUNCED_IP to your server's public IP."
    );
  }
  return undefined;
}

export async function initMediasoup(): Promise<void> {
  if (announcedIp === undefined) {
    announcedIp = await resolveAnnouncedIp();
  }
  const listenIp = process.env.MEDIASOUP_LISTEN_IP || "0.0.0.0";
  logger.info(
    { listenIp, announcedIp: announcedIp ?? "(none — see warning above)" },
    "mediasoup WebRTC transport config"
  );

  mediasoupWorker = await mediasoup.createWorker({
    logLevel: "warn",
    rtcMinPort: 40000,
    rtcMaxPort: 49999,
  });

  mediasoupWorker.on("died", () => {
    logger.error("mediasoup worker died, restarting...");
    // Restart the worker
    setTimeout(() => {
      initMediasoup().catch((err) =>
        logger.error({ err }, "Failed to restart mediasoup worker")
      );
    }, 2000);
  });

  logger.info("mediasoup worker started");
}

export async function createRoom(
  hostName: string,
  title: string,
  hostSocketId: string,
  hostPeerId: string
): Promise<Room> {
  if (!mediasoupWorker) {
    throw new Error("mediasoup worker not initialized");
  }

  const router = await mediasoupWorker.createRouter({ mediaCodecs });
  const roomId = uuidv4().replace(/-/g, "").substring(0, 12);

  const room: Room = {
    id: roomId,
    hostName,
    title,
    hostSocketId,
    hostPeerId,
    hostSecret: uuidv4(),
    isLive: true,
    createdAt: new Date().toISOString(),
    viewers: new Map(),
    router,
  };

  rooms.set(roomId, room);
  logger.info({ roomId, hostName }, "Room created");
  return room;
}

export function getRoom(roomId: string): Room | undefined {
  return rooms.get(roomId);
}

export function getAllRooms(): Room[] {
  return Array.from(rooms.values()).filter((r) => r.isLive);
}

export function endRoom(roomId: string): boolean {
  const room = rooms.get(roomId);
  if (!room) return false;

  room.isLive = false;
  room.router.close();
  rooms.delete(roomId);
  logger.info({ roomId }, "Room ended");
  return true;
}

export function getViewerCount(roomId: string): number {
  const room = rooms.get(roomId);
  return room ? room.viewers.size : 0;
}

export function addViewer(roomId: string, viewer: Viewer): boolean {
  const room = rooms.get(roomId);
  if (!room) return false;
  if (room.viewers.size >= MAX_VIEWERS) return false;

  if (!viewer.consumers) (viewer as Viewer).consumers = new Map();
  room.viewers.set(viewer.peerId, viewer);
  return true;
}

export function removeViewer(roomId: string, peerId: string): void {
  const room = rooms.get(roomId);
  if (!room) return;

  const viewer = room.viewers.get(peerId);
  if (viewer) {
    viewer.consumers?.forEach((c) => c.close());
    viewer.consumerTransport?.close();
    viewer.producer?.close();
    viewer.producerTransport?.close();
    room.viewers.delete(peerId);
  }
}

export function getViewer(
  roomId: string,
  peerId: string
): Viewer | undefined {
  return rooms.get(roomId)?.viewers.get(peerId);
}

export function getRoomBySocketId(socketId: string): Room | undefined {
  for (const room of rooms.values()) {
    if (room.hostSocketId === socketId) return room;
    for (const viewer of room.viewers.values()) {
      if (viewer.socketId === socketId) return room;
    }
  }
  return undefined;
}

export function getViewerBySocketId(
  socketId: string
): { room: Room; viewer: Viewer } | undefined {
  for (const room of rooms.values()) {
    for (const viewer of room.viewers.values()) {
      if (viewer.socketId === socketId) return { room, viewer };
    }
  }
  return undefined;
}

function getWebRtcTransportOptions(): mediasoup.types.WebRtcTransportOptions {
  const listenIp = process.env.MEDIASOUP_LISTEN_IP || "0.0.0.0";
  return {
    listenInfos: [
      {
        protocol: "udp",
        ip: listenIp,
        announcedAddress: announcedIp,
      },
      {
        protocol: "tcp",
        ip: listenIp,
        announcedAddress: announcedIp,
      },
    ],
    enableUdp: true,
    enableTcp: true,
    preferUdp: true,
  };
}

export async function createWebRtcTransport(
  roomId: string
): Promise<mediasoup.types.WebRtcTransport> {
  const room = rooms.get(roomId);
  if (!room) throw new Error("Room not found");

  const transport = await room.router.createWebRtcTransport(
    getWebRtcTransportOptions()
  );

  transport.on("dtlsstatechange", (dtlsState) => {
    logger.info({ roomId, transportId: transport.id, dtlsState }, "Transport DTLS state changed");
    if (dtlsState === "closed") {
      transport.close();
    }
  });

  transport.on("icestatechange", (iceState) => {
    logger.info({ roomId, transportId: transport.id, iceState }, "Transport ICE state changed");
  });

  return transport;
}

export { MAX_VIEWERS };
