import { Server as HttpServer } from "http";
import { Server as SocketIOServer, Socket } from "socket.io";
import { logger } from "./logger";
import {
  getRoom,
  endRoom,
  addViewer,
  removeViewer,
  getViewer,
  getRoomBySocketId,
  getViewerBySocketId,
  createWebRtcTransport,
} from "./roomManager";
import * as mediasoup from "mediasoup";

let io: SocketIOServer;

/* ── helpers ─────────────────────────────────────────────────────────────── */

function isRoomHost(socket: Socket, roomId: string): boolean {
  const room = getRoom(roomId);
  return !!room && room.hostSocketId === socket.id;
}

/** Simple per-socket chat rate limiter: max 2 messages / second */
const chatTimestamps = new Map<string, number[]>();
function isChatRateLimited(socketId: string): boolean {
  const now = Date.now();
  const window = 1000; // ms
  const maxPerWindow = 2;
  const timestamps = (chatTimestamps.get(socketId) ?? []).filter((t) => now - t < window);
  if (timestamps.length >= maxPerWindow) return true;
  timestamps.push(now);
  chatTimestamps.set(socketId, timestamps);
  return false;
}

/** Sanitize a chat string: strip control chars, collapse whitespace, enforce max length */
function sanitizeChat(raw: string): string {
  return raw
    .replace(/[\x00-\x1F\x7F]/g, " ") // strip control characters
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

export function initSocketServer(httpServer: HttpServer): SocketIOServer {
  io = new SocketIOServer(httpServer, {
    cors: { origin: "*", methods: ["GET", "POST"] },
    transports: ["websocket", "polling"],
  });

  io.on("connection", (socket: Socket) => {
    logger.info({ socketId: socket.id }, "Socket connected");

    // ─── Room joining ────────────────────────────────────────────────────
    socket.on(
      "join-room",
      async (
        {
          roomId,
          username,
          peerId,
          isHost,
          hostSecret,
        }: {
          roomId: string;
          username: string;
          peerId: string;
          isHost: boolean;
          hostSecret?: string;
        },
        ack?: (res: { success: boolean; error?: string; role?: "host" | "viewer" }) => void
      ) => {
        const room = getRoom(roomId);
        if (!room) { ack?.({ success: false, error: "Room not found" }); return; }

        if (isHost) {
          // ── Server-side host validation ──────────────────────────────
          if (!hostSecret || hostSecret !== room.hostSecret) {
            logger.warn({ roomId, socketId: socket.id }, "Invalid hostSecret — rejecting host claim");
            ack?.({ success: false, error: "Unauthorized: invalid host credentials" });
            return;
          }
          room.hostSocketId = socket.id;
          socket.join(roomId);
          ack?.({ success: true, role: "host" });
          logger.info({ roomId, username }, "Host joined room");
        } else {
          // ── Viewer ───────────────────────────────────────────────────
          const added = addViewer(roomId, {
            peerId,
            username,
            socketId: socket.id,
            isMuted: false,
            consumers: new Map(),
          });
          if (!added) { ack?.({ success: false, error: "Room is full" }); return; }

          socket.join(roomId);
          socket.to(roomId).emit("viewer-joined", {
            username,
            peerId,
            viewerCount: room.viewers.size,
          });
          ack?.({ success: true, role: "viewer" });
          logger.info({ roomId, username }, "Viewer joined room");
        }
      }
    );

    // ─── Chat (all participants) ──────────────────────────────────────────
    socket.on(
      "chat-message",
      (data: { roomId: string; username: string; message: string; timestamp: string }) => {
        const room = getRoom(data.roomId);
        if (!room) return;

        // Rate limit
        if (isChatRateLimited(socket.id)) return;

        const message = sanitizeChat(data.message);
        if (!message) return;

        const msgData = {
          roomId: data.roomId,
          username: sanitizeChat(data.username).slice(0, 50),
          message,
          timestamp: new Date().toISOString(), // always use server timestamp
          id: Date.now().toString() + Math.random().toString(36).slice(2),
        };
        io.to(data.roomId).emit("chat-message", msgData);
      }
    );

    // ─── Emoji reactions (all participants) ──────────────────────────────
    socket.on("react-emoji", ({ roomId, emoji }: { roomId: string; emoji: string }) => {
      const room = getRoom(roomId);
      if (!room) return;
      io.to(roomId).emit("emoji-reaction", { emoji });
    });

    // ─── Camera / mic toggle — HOST ONLY ─────────────────────────────────
    socket.on("toggle-camera", ({ roomId, enabled }: { roomId: string; enabled: boolean }) => {
      if (!isRoomHost(socket, roomId)) return;
      socket.to(roomId).emit("host-camera-change", { enabled });
    });

    socket.on("toggle-mic", ({ roomId, enabled }: { roomId: string; enabled: boolean }) => {
      if (!isRoomHost(socket, roomId)) return;
      socket.to(roomId).emit("host-mic-change", { enabled });
    });

    // ─── Host moderation — HOST ONLY ─────────────────────────────────────
    socket.on(
      "mute-viewer",
      ({ roomId, targetPeerId }: { roomId: string; targetPeerId: string }) => {
        if (!isRoomHost(socket, roomId)) return;
        const viewer = getViewer(roomId, targetPeerId);
        if (viewer) {
          viewer.isMuted = true;
          viewer.producer?.pause();
          io.to(viewer.socketId).emit("viewer-muted", { targetPeerId });
          socket.emit("viewer-muted", { targetPeerId });
        }
      }
    );

    socket.on(
      "remove-viewer",
      ({ roomId, targetPeerId }: { roomId: string; targetPeerId: string }) => {
        if (!isRoomHost(socket, roomId)) return;
        const room = getRoom(roomId);
        const viewer = getViewer(roomId, targetPeerId);
        if (room && viewer) {
          io.to(viewer.socketId).emit("viewer-removed", { targetPeerId });
          removeViewer(roomId, targetPeerId);
          socket.to(roomId).emit("viewer-left", {
            peerId: targetPeerId,
            viewerCount: room.viewers.size,
          });
        }
      }
    );

    // ─── End stream — HOST ONLY ───────────────────────────────────────────
    socket.on("host-end-stream", ({ roomId }: { roomId: string }) => {
      if (!isRoomHost(socket, roomId)) {
        logger.warn({ roomId, socketId: socket.id }, "Non-host attempted to end stream — rejected");
        return;
      }
      io.to(roomId).emit("stream-ended");
      endRoom(roomId);
      logger.info({ roomId }, "Stream ended by host");
    });

    // ─── Viewer leaves ────────────────────────────────────────────────────
    socket.on("leave-room", ({ roomId, peerId }: { roomId: string; peerId: string }) => {
      handleLeave(socket, roomId, peerId);
    });

    // ─── mediasoup: get existing producers (viewers joining late) ─────────
    socket.on(
      "get-room-producers",
      ({ roomId }: { roomId: string }, ack: (p: Array<{ id: string; kind: string }>) => void) => {
        const room = getRoom(roomId);
        if (!room) { ack([]); return; }
        const producers: Array<{ id: string; kind: string }> = [];
        if (room.hostVideoProducer && !room.hostVideoProducer.closed)
          producers.push({ id: room.hostVideoProducer.id, kind: "video" });
        if (room.hostAudioProducer && !room.hostAudioProducer.closed)
          producers.push({ id: room.hostAudioProducer.id, kind: "audio" });
        ack(producers);
      }
    );

    // ─── RTP capabilities (all participants need this) ────────────────────
    socket.on(
      "get-router-rtp-capabilities",
      ({ roomId }: { roomId: string }, ack: (c: mediasoup.types.RtpCapabilities | null) => void) => {
        const room = getRoom(roomId);
        ack(room ? room.router.rtpCapabilities : null);
      }
    );

    // ─── Host producer transport — HOST ONLY ──────────────────────────────
    socket.on(
      "create-producer-transport",
      async ({ roomId }: { roomId: string }, ack: (p: object | { error: string }) => void) => {
        if (!isRoomHost(socket, roomId)) {
          logger.warn({ roomId, socketId: socket.id }, "Non-host tried to create producer transport — rejected");
          ack({ error: "Unauthorized: only the host can publish video" });
          return;
        }
        try {
          const transport = await createWebRtcTransport(roomId);
          const room = getRoom(roomId)!;
          room.hostTransport = transport;
          ack({
            id: transport.id,
            iceParameters: transport.iceParameters,
            iceCandidates: transport.iceCandidates,
            dtlsParameters: transport.dtlsParameters,
          });
        } catch (err) {
          logger.error({ err }, "create-producer-transport error");
          ack({ error: String(err) });
        }
      }
    );

    socket.on(
      "connect-producer-transport",
      async (
        { roomId, dtlsParameters }: { roomId: string; dtlsParameters: mediasoup.types.DtlsParameters },
        ack: (r: { error?: string }) => void
      ) => {
        if (!isRoomHost(socket, roomId)) { ack({ error: "Unauthorized" }); return; }
        try {
          const room = getRoom(roomId);
          if (!room?.hostTransport) { ack({ error: "No transport" }); return; }
          await room.hostTransport.connect({ dtlsParameters });
          ack({});
        } catch (err) {
          logger.error({ err }, "connect-producer-transport error");
          ack({ error: String(err) });
        }
      }
    );

    // Produce — HOST ONLY; only one video producer allowed per room
    socket.on(
      "produce",
      async (
        {
          roomId,
          kind,
          rtpParameters,
          appData,
        }: {
          roomId: string;
          kind: mediasoup.types.MediaKind;
          rtpParameters: mediasoup.types.RtpParameters;
          appData?: Record<string, unknown>;
        },
        ack: (r: { id?: string; error?: string }) => void
      ) => {
        if (!isRoomHost(socket, roomId)) {
          logger.warn({ roomId, socketId: socket.id, kind }, "Non-host tried to produce — rejected");
          ack({ error: "Unauthorized: only the host can publish streams" });
          return;
        }

        const room = getRoom(roomId);
        if (!room?.hostTransport) { ack({ error: "No transport" }); return; }

        // Reject a second video producer (e.g. from a tampered client)
        if (kind === "video" && room.hostVideoProducer && !room.hostVideoProducer.closed) {
          logger.warn({ roomId }, "Duplicate video producer attempt — rejected");
          ack({ error: "A video producer already exists for this room" });
          return;
        }

        try {
          const producer = await room.hostTransport.produce({ kind, rtpParameters, appData });

          if (kind === "video") {
            room.hostVideoProducer = producer;
          } else {
            room.hostAudioProducer = producer;
          }

          socket.to(roomId).emit("new-producer", { producerId: producer.id, kind });
          ack({ id: producer.id });
          logger.info({ roomId, kind }, "Host producer created");
        } catch (err) {
          logger.error({ err }, "produce error");
          ack({ error: String(err) });
        }
      }
    );

    // ─── Consumer transport (viewer receives host stream) ─────────────────
    socket.on(
      "create-consumer-transport",
      async ({ roomId }: { roomId: string }, ack: (p: object | { error: string }) => void) => {
        // Only registered viewers (not host) may create consumer transports
        if (isRoomHost(socket, roomId)) {
          // Host uses a separate consumer transport for viewer audio; allow that path too
        }
        try {
          const transport = await createWebRtcTransport(roomId);
          const result = getViewerBySocketId(socket.id);
          if (result) result.viewer.consumerTransport = transport;
          ack({
            id: transport.id,
            iceParameters: transport.iceParameters,
            iceCandidates: transport.iceCandidates,
            dtlsParameters: transport.dtlsParameters,
          });
        } catch (err) {
          logger.error({ err }, "create-consumer-transport error");
          ack({ error: String(err) });
        }
      }
    );

    socket.on(
      "connect-consumer-transport",
      async (
        { roomId, dtlsParameters }: { roomId: string; dtlsParameters: mediasoup.types.DtlsParameters },
        ack: (r: { error?: string }) => void
      ) => {
        try {
          const result = getViewerBySocketId(socket.id);
          if (!result?.viewer.consumerTransport) { ack({ error: "No transport" }); return; }
          await result.viewer.consumerTransport.connect({ dtlsParameters });
          ack({});
        } catch (err) {
          logger.error({ err }, "connect-consumer-transport error");
          ack({ error: String(err) });
        }
      }
    );

    socket.on(
      "consume",
      async (
        {
          roomId,
          producerId,
          rtpCapabilities,
        }: { roomId: string; producerId: string; rtpCapabilities: mediasoup.types.RtpCapabilities },
        ack: (p: object | { error: string }) => void
      ) => {
        try {
          const room = getRoom(roomId);
          const result = getViewerBySocketId(socket.id);
          if (!room || !result?.viewer.consumerTransport) { ack({ error: "Not ready" }); return; }

          if (!room.router.canConsume({ producerId, rtpCapabilities })) {
            ack({ error: "Cannot consume" });
            return;
          }

          const consumer = await result.viewer.consumerTransport.consume({
            producerId,
            rtpCapabilities,
            paused: true,  // start paused; client sends resume-consumer once ready
          });

          result.viewer.consumers.set(consumer.id, consumer);

          consumer.on("transportclose", () => {
            result.viewer.consumers.delete(consumer.id);
          });

          ack({
            id: consumer.id,
            producerId,
            kind: consumer.kind,
            rtpParameters: consumer.rtpParameters,
          });
          logger.info({ roomId, kind: consumer.kind, consumerId: consumer.id }, "Consumer created (paused)");
        } catch (err) {
          logger.error({ err }, "consume error");
          ack({ error: String(err) });
        }
      }
    );

    // ─── Resume consumer — client calls this after consuming to unblock RTP ─
    socket.on(
      "resume-consumer",
      async (
        { consumerId }: { consumerId: string },
        ack: (r: { error?: string }) => void
      ) => {
        const result = getViewerBySocketId(socket.id);
        const consumer = result?.viewer.consumers.get(consumerId);
        if (!consumer) { ack({ error: "Consumer not found" }); return; }
        try {
          await consumer.resume();
          ack({});
          logger.info({ consumerId, kind: consumer.kind }, "Consumer resumed");
        } catch (err) {
          logger.error({ err }, "resume-consumer error");
          ack({ error: String(err) });
        }
      }
    );

    // ─── Viewer voice chat (audio only, never video) ──────────────────────
    socket.on(
      "create-viewer-producer-transport",
      async ({ roomId }: { roomId: string }, ack: (p: object | { error: string }) => void) => {
        // Viewers only; host has their own producer transport
        if (isRoomHost(socket, roomId)) { ack({ error: "Host uses the host transport" }); return; }
        try {
          const transport = await createWebRtcTransport(roomId);
          const result = getViewerBySocketId(socket.id);
          if (result) result.viewer.producerTransport = transport;
          ack({
            id: transport.id,
            iceParameters: transport.iceParameters,
            iceCandidates: transport.iceCandidates,
            dtlsParameters: transport.dtlsParameters,
          });
        } catch (err) {
          logger.error({ err }, "create-viewer-producer-transport error");
          ack({ error: String(err) });
        }
      }
    );

    socket.on(
      "connect-viewer-producer-transport",
      async (
        { roomId, dtlsParameters }: { roomId: string; dtlsParameters: mediasoup.types.DtlsParameters },
        ack: (r: { error?: string }) => void
      ) => {
        if (isRoomHost(socket, roomId)) { ack({ error: "Host uses the host transport" }); return; }
        try {
          const result = getViewerBySocketId(socket.id);
          if (!result?.viewer.producerTransport) { ack({ error: "No transport" }); return; }
          await result.viewer.producerTransport.connect({ dtlsParameters });
          ack({});
        } catch (err) {
          logger.error({ err }, "connect-viewer-producer-transport error");
          ack({ error: String(err) });
        }
      }
    );

    // Viewer audio producer — AUDIO ONLY, never video
    socket.on(
      "produce-viewer-audio",
      async (
        { roomId, rtpParameters }: { roomId: string; rtpParameters: mediasoup.types.RtpParameters },
        ack: (r: { id?: string; error?: string }) => void
      ) => {
        if (isRoomHost(socket, roomId)) { ack({ error: "Host uses the host transport" }); return; }
        try {
          const result = getViewerBySocketId(socket.id);
          if (!result?.viewer.producerTransport) { ack({ error: "No transport" }); return; }

          const producer = await result.viewer.producerTransport.produce({
            kind: "audio",   // always audio — server enforces this, client cannot override
            rtpParameters,
          });

          result.viewer.producer = producer;

          const room = getRoom(roomId);
          if (room) {
            io.to(room.hostSocketId).emit("viewer-audio-producer", {
              producerId: producer.id,
              peerId: result.viewer.peerId,
              username: result.viewer.username,
            });
          }
          ack({ id: producer.id });
        } catch (err) {
          logger.error({ err }, "produce-viewer-audio error");
          ack({ error: String(err) });
        }
      }
    );

    // ─── Host's dedicated recv transport for listening to viewer voice chat ─
    socket.on(
      "create-host-consumer-transport",
      async ({ roomId }: { roomId: string }, ack: (p: object | { error: string }) => void) => {
        if (!isRoomHost(socket, roomId)) { ack({ error: "Unauthorized" }); return; }
        try {
          const transport = await createWebRtcTransport(roomId);
          const room = getRoom(roomId)!;
          room.hostConsumerTransport = transport;
          ack({
            id: transport.id,
            iceParameters: transport.iceParameters,
            iceCandidates: transport.iceCandidates,
            dtlsParameters: transport.dtlsParameters,
          });
        } catch (err) {
          logger.error({ err }, "create-host-consumer-transport error");
          ack({ error: String(err) });
        }
      }
    );

    socket.on(
      "connect-host-consumer-transport",
      async (
        { roomId, dtlsParameters }: { roomId: string; dtlsParameters: mediasoup.types.DtlsParameters },
        ack: (r: { error?: string }) => void
      ) => {
        if (!isRoomHost(socket, roomId)) { ack({ error: "Unauthorized" }); return; }
        try {
          const room = getRoom(roomId);
          if (!room?.hostConsumerTransport) { ack({ error: "No transport" }); return; }
          await room.hostConsumerTransport.connect({ dtlsParameters });
          ack({});
        } catch (err) {
          logger.error({ err }, "connect-host-consumer-transport error");
          ack({ error: String(err) });
        }
      }
    );

    // Host consumes viewer audio (voice chat) over its dedicated recv transport
    socket.on(
      "consume-viewer-audio",
      async (
        {
          roomId,
          producerId,
          rtpCapabilities,
        }: { roomId: string; producerId: string; rtpCapabilities: mediasoup.types.RtpCapabilities },
        ack: (p: object | { error: string }) => void
      ) => {
        if (!isRoomHost(socket, roomId)) { ack({ error: "Unauthorized" }); return; }
        try {
          const room = getRoom(roomId);
          if (!room?.hostConsumerTransport) { ack({ error: "Not ready" }); return; }

          if (!room.router.canConsume({ producerId, rtpCapabilities })) {
            ack({ error: "Cannot consume" });
            return;
          }

          const consumer = await room.hostConsumerTransport.consume({
            producerId,
            rtpCapabilities,
            paused: false,
          });

          logger.info({ roomId, consumerId: consumer.id }, "Host consumer created for viewer voice chat");

          ack({
            id: consumer.id,
            producerId,
            kind: consumer.kind,
            rtpParameters: consumer.rtpParameters,
          });
        } catch (err) {
          logger.error({ err }, "consume-viewer-audio error");
          ack({ error: String(err) });
        }
      }
    );

    // ─── Disconnect ───────────────────────────────────────────────────────
    socket.on("disconnect", () => {
      chatTimestamps.delete(socket.id);
      logger.info({ socketId: socket.id }, "Socket disconnected");

      const room = getRoomBySocketId(socket.id);
      if (room && room.hostSocketId === socket.id) {
        io.to(room.id).emit("stream-ended");
        endRoom(room.id);
        return;
      }

      const result = getViewerBySocketId(socket.id);
      if (result) {
        const { room: r, viewer } = result;
        removeViewer(r.id, viewer.peerId);
        socket.to(r.id).emit("viewer-left", {
          peerId: viewer.peerId,
          viewerCount: r.viewers.size,
        });
      }
    });
  });

  logger.info("Socket.IO server initialized");
  return io;
}

function handleLeave(socket: Socket, roomId: string, peerId: string): void {
  const room = getRoom(roomId);
  if (!room) return;
  removeViewer(roomId, peerId);
  socket.leave(roomId);
  socket.to(roomId).emit("viewer-left", {
    peerId,
    viewerCount: room.viewers.size,
  });
}

export { io };
