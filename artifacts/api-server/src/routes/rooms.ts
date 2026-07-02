import { Router, type IRouter } from "express";
import { v4 as uuidv4 } from "uuid";
import {
  CreateRoomBody,
  GetRoomParams,
  EndRoomParams,
  GetViewerCountParams,
  JoinRoomParams,
  JoinRoomBody,
} from "@workspace/api-zod";
import {
  createRoom,
  getRoom,
  getAllRooms,
  endRoom,
  getViewerCount,
  addViewer,
} from "../lib/roomManager";

const router: IRouter = Router();

// POST /rooms - create a room
router.post("/rooms", async (req, res): Promise<void> => {
  const parsed = CreateRoomBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { hostName, title } = parsed.data;
  const hostPeerId = uuidv4();

  try {
    const room = await createRoom(hostName, title, "", hostPeerId);
    const baseUrl =
      process.env.PUBLIC_URL ||
      `${req.protocol}://${req.get("host")}`;

    res.status(201).json({
      id: room.id,
      hostName: room.hostName,
      title: room.title,
      viewerCount: room.viewers.size,
      maxViewers: 40,
      isLive: room.isLive,
      createdAt: room.createdAt,
      shareUrl: `${baseUrl}/live/${room.id}`,
      hostSecret: room.hostSecret,   // returned ONLY to the creator; never exposed elsewhere
    });
  } catch (err) {
    req.log.error({ err }, "Failed to create room");
    res.status(500).json({ error: "Failed to create room" });
  }
});

// GET /rooms/active - list active rooms
router.get("/rooms/active", async (_req, res): Promise<void> => {
  const baseUrl =
    process.env.PUBLIC_URL ||
    `${_req.protocol}://${_req.get("host")}`;

  const rooms = getAllRooms().map((room) => ({
    id: room.id,
    hostName: room.hostName,
    title: room.title,
    viewerCount: room.viewers.size,
    maxViewers: 40,
    isLive: room.isLive,
    createdAt: room.createdAt,
    shareUrl: `${baseUrl}/live/${room.id}`,
  }));

  res.json(rooms);
});

// GET /rooms/:roomId - get room info
router.get("/rooms/:roomId", async (req, res): Promise<void> => {
  const params = GetRoomParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const room = getRoom(params.data.roomId);
  if (!room) {
    res.status(404).json({ error: "Room not found" });
    return;
  }

  const baseUrl =
    process.env.PUBLIC_URL ||
    `${req.protocol}://${req.get("host")}`;

  res.json({
    id: room.id,
    hostName: room.hostName,
    title: room.title,
    viewerCount: room.viewers.size,
    maxViewers: 40,
    isLive: room.isLive,
    createdAt: room.createdAt,
    shareUrl: `${baseUrl}/live/${room.id}`,
  });
});

// DELETE /rooms/:roomId - end room
router.delete("/rooms/:roomId", async (req, res): Promise<void> => {
  const params = EndRoomParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const ended = endRoom(params.data.roomId);
  if (!ended) {
    res.status(404).json({ error: "Room not found" });
    return;
  }

  res.json({ success: true, message: "Room ended" });
});

// GET /rooms/:roomId/viewers - get viewer count
router.get("/rooms/:roomId/viewers", async (req, res): Promise<void> => {
  const params = GetViewerCountParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const room = getRoom(params.data.roomId);
  if (!room) {
    res.status(404).json({ error: "Room not found" });
    return;
  }

  res.json({
    roomId: params.data.roomId,
    count: getViewerCount(params.data.roomId),
  });
});

// POST /rooms/:roomId/join - join room as viewer
router.post("/rooms/:roomId/join", async (req, res): Promise<void> => {
  const params = JoinRoomParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const body = JoinRoomBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  const room = getRoom(params.data.roomId);
  if (!room) {
    res.status(404).json({ error: "Room not found" });
    return;
  }

  if (room.viewers.size >= 40) {
    res.status(400).json({ error: "Room is full (max 40 viewers)" });
    return;
  }

  const peerId = uuidv4();

  res.json({
    roomId: params.data.roomId,
    username: body.data.username,
    peerId,
    routerRtpCapabilities: room.router.rtpCapabilities,
  });
});

export default router;
