import { useEffect, useState, useRef, useCallback } from "react";
import { useRoute, useLocation } from "wouter";
import { io, Socket } from "socket.io-client";
import { Device, types as MSTypes } from "mediasoup-client";
type Transport = MSTypes.Transport;
type Producer = MSTypes.Producer;
type Consumer = MSTypes.Consumer;
type RtpCapabilities = MSTypes.RtpCapabilities;
import {
  useGetRoom,
  useJoinRoom,
  useEndRoom,
  useGetViewerCount,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  VideoOff,
  Mic,
  MicOff,
  Video,
  PhoneOff,
  Send,
  Users,
  Share2,
  RefreshCw,
  Circle,
  Square,
  Download,
  CameraOff,
  Maximize,
  Minimize,
  Smartphone,
  Monitor,
  Headphones,
} from "lucide-react";
import { ScrollArea } from "@/components/ui/scroll-area";
import { QRCodeSVG } from "qrcode.react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

/* ─── Types ─────────────────────────────────────────────────────────────── */
interface ChatMsg {
  id: string;
  username: string;
  message: string;
  timestamp: string;
}

interface EmojiFloat {
  id: string;
  emoji: string;
  x: number;
}

/* ─── Module-level socket (persist across re-renders) ───────────────────── */
let _socket: Socket | null = null;
function getSocket(): Socket {
  if (!_socket || _socket.disconnected) {
    _socket = io(window.location.origin, {
      path: import.meta.env.BASE_URL + "socket.io",
      transports: ["websocket", "polling"],
    });
  }
  return _socket;
}

export default function LiveRoom() {
  const [, params] = useRoute("/live/:roomId");
  const roomId = params?.roomId ?? "";
  const [, setLocation] = useLocation();

  const isHost = localStorage.getItem(`livestream_host_${roomId}`) === "true";
  const username = localStorage.getItem("livestream_username") ?? "Anonymous";

  /* ── REST hooks ── */
  const { data: room, isLoading: roomLoading } = useGetRoom(roomId);
  const { data: viewerCountData } = useGetViewerCount(roomId);
  const joinRoom = useJoinRoom();
  const endRoom = useEndRoom();

  /* ── Connection state ── */
  const [connected, setConnected] = useState(false);
  const [streamReady, setStreamReady] = useState(false); // host: producing / viewer: consuming
  const [streamEnded, setStreamEnded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [liveViewerCount, setLiveViewerCount] = useState<number | null>(null);

  /* ── Media controls ── */
  const [micEnabled, setMicEnabled] = useState(true);
  const [camEnabled, setCamEnabled] = useState(true);
  const [facingMode, setFacingMode] = useState<"user" | "environment">("user");
  const [flipping, setFlipping] = useState(false);

  /* ── Autoplay mute fallback ── */
  const [mutedByAutoplay, setMutedByAutoplay] = useState(false);

  /* ── Recording ── */
  const [recording, setRecording] = useState(false);
  const [recordingBlob, setRecordingBlob] = useState<Blob | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordingChunksRef = useRef<Blob[]>([]);

  /* ── Chat & reactions ── */
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [emojis, setEmojis] = useState<EmojiFloat[]>([]);

  /* ── Fullscreen ── */
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [orientation, setOrientation] = useState<"portrait" | "landscape" | null>(null);
  const videoAreaRef = useRef<HTMLDivElement>(null);

  /* ── Refs ── */
  const localVideoRef = useRef<HTMLVideoElement>(null);   // host preview
  const remoteVideoRef = useRef<HTMLVideoElement>(null);  // viewer display
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);

  /* mediasoup refs */
  const deviceRef = useRef<Device | null>(null);
  const producerTransportRef = useRef<Transport | null>(null);
  const consumerTransportRef = useRef<Transport | null>(null);
  const videoProducerRef = useRef<Producer | null>(null);
  const audioProducerRef = useRef<Producer | null>(null);
  const consumersRef = useRef<Map<string, Consumer>>(new Map());

  /* ── Voice chat (viewer joins voice; host listens) ── */
  const [voiceChatActive, setVoiceChatActive] = useState(false);
  const [voiceChatMuted, setVoiceChatMuted] = useState(false);
  const [voiceChatConnecting, setVoiceChatConnecting] = useState(false);
  const voiceStreamRef = useRef<MediaStream | null>(null);
  const voiceProducerTransportRef = useRef<Transport | null>(null);
  const voiceProducerRef = useRef<Producer | null>(null);
  /* Host-side: dedicated recv transport + one <audio> element per viewer producer */
  const hostConsumerTransportRef = useRef<Transport | null>(null);
  const hostVoiceConsumersRef = useRef<Map<string, Consumer>>(new Map());
  const hostVoiceAudioElsRef = useRef<Map<string, HTMLAudioElement>>(new Map());

  /* ─── Helper: socket emit as promise ─────────────────────────────────── */
  const emitAsync = useCallback(
    <T,>(event: string, data: unknown): Promise<T> =>
      new Promise((resolve, reject) => {
        const sock = getSocket();
        sock.emit(event, data, (res: T & { error?: string }) => {
          if (res && "error" in res && res.error) reject(new Error(res.error));
          else resolve(res);
        });
      }),
    []
  );

  /* ─── HOST: start producing ───────────────────────────────────────────── */
  const startProducing = useCallback(
    async (stream: MediaStream, device: Device) => {
      const sock = getSocket();
      try {
        console.log("[WebRTC:Host] Creating producer transport...");
        const tParams = await emitAsync<{
          id: string;
          iceParameters: object;
          iceCandidates: object[];
          dtlsParameters: object;
        }>("create-producer-transport", { roomId });
        console.log("[WebRTC:Host] Producer transport params received:", tParams.id);

        const transport = device.createSendTransport(tParams as never);
        producerTransportRef.current = transport;

        transport.on("connect", ({ dtlsParameters }, callback, errback) => {
          console.log("[WebRTC:Host] Producer transport DTLS connecting...");
          emitAsync("connect-producer-transport", { roomId, dtlsParameters })
            .then(() => { console.log("[WebRTC:Host] Producer transport DTLS connected"); callback(); })
            .catch((err) => { console.error("[WebRTC:Host] Producer transport DTLS failed:", err); errback(err); });
        });

        transport.on("connectionstatechange", (state) => {
          console.log("[WebRTC:Host] Producer transport ICE/connection state:", state);
          if (state === "failed") console.error("[WebRTC:Host] ICE connection FAILED — check STUN/TURN config");
          if (state === "connected") console.log("[WebRTC:Host] ICE connected ✓");
        });

        transport.on("produce", async ({ kind, rtpParameters, appData }, callback, errback) => {
          console.log("[WebRTC:Host] transport.produce event: kind =", kind);
          try {
            const { id } = await emitAsync<{ id: string }>("produce", {
              roomId,
              kind,
              rtpParameters,
              appData,
            });
            console.log("[WebRTC:Host] Producer created on server: id =", id, "kind =", kind);
            callback({ id });
          } catch (err) {
            console.error("[WebRTC:Host] produce error:", err);
            errback(err as Error);
          }
        });

        const videoTrack = stream.getVideoTracks()[0];
        const audioTrack = stream.getAudioTracks()[0];

        if (videoTrack) {
          console.log("[WebRTC:Host] Producing video track:", videoTrack.label, "enabled:", videoTrack.enabled);
          const vp = await transport.produce({
            track: videoTrack,
            encodings: [
              { maxBitrate: 500_000, scaleResolutionDownBy: 4 },
              { maxBitrate: 1_000_000, scaleResolutionDownBy: 2 },
              { maxBitrate: 2_500_000, scaleResolutionDownBy: 1 },
            ],
            codecOptions: { videoGoogleStartBitrate: 1000 },
          });
          videoProducerRef.current = vp;
          console.log("[WebRTC:Host] Video producer created: id =", vp.id, "paused =", vp.paused);
          vp.on("transportclose", () => console.warn("[WebRTC:Host] Video producer: transportclose"));
          vp.on("trackended", () => console.warn("[WebRTC:Host] Video producer: trackended"));
        }
        if (audioTrack) {
          console.log("[WebRTC:Host] Producing audio track:", audioTrack.label);
          const ap = await transport.produce({
            track: audioTrack,
            codecOptions: { opusStereo: true, opusDtx: true },
          });
          audioProducerRef.current = ap;
          console.log("[WebRTC:Host] Audio producer created: id =", ap.id);
        }

        sock.emit("toggle-camera", { roomId, enabled: true });
        sock.emit("toggle-mic", { roomId, enabled: true });

        setStreamReady(true);
        console.log("[WebRTC:Host] Stream is live ✓");
      } catch (err) {
        console.error("[WebRTC:Host] startProducing failed:", err);
        setError(`Stream failed: ${(err as Error).message}`);
      }
    },
    [roomId, emitAsync]
  );

  /* ─── VIEWER: consume a producer ─────────────────────────────────────── */
  const consumeProducer = useCallback(
    async (producerId: string, kind: "video" | "audio") => {
      const device = deviceRef.current;
      const transport = consumerTransportRef.current;

      console.log(`[WebRTC:Viewer] consumeProducer: producerId=${producerId} kind=${kind}`);

      if (!device || !transport) {
        console.warn("[WebRTC:Viewer] consumeProducer: device or transport not ready", { device: !!device, transport: !!transport });
        return;
      }

      try {
        console.log("[WebRTC:Viewer] Requesting consume params from server...");
        const consumerParams = await emitAsync<{
          id: string;
          producerId: string;
          kind: string;
          rtpParameters: object;
        }>("consume", {
          roomId,
          producerId,
          rtpCapabilities: device.rtpCapabilities,
        });
        console.log("[WebRTC:Viewer] Consumer params received: id =", consumerParams.id, "kind =", consumerParams.kind);

        const consumer = await transport.consume(consumerParams as never);
        consumersRef.current.set(consumer.id, consumer);
        console.log(`[WebRTC:Viewer] Client-side consumer created: id=${consumer.id} kind=${consumer.kind} paused=${consumer.paused}`);

        // 1. Resume client-side (unblocks local RTP decoder)
        consumer.resume();
        console.log(`[WebRTC:Viewer] Client-side consumer.resume() called`);

        // 2. Resume server-side consumer (server created it with paused:true)
        await emitAsync("resume-consumer", { consumerId: consumer.id });
        console.log(`[WebRTC:Viewer] Server-side consumer resumed ✓`);

        consumer.on("trackended", () => console.warn(`[WebRTC:Viewer] Consumer trackended: ${consumer.id}`));
        consumer.on("transportclose", () => console.warn(`[WebRTC:Viewer] Consumer transportclose: ${consumer.id}`));

        const track = consumer.track;
        console.log(`[WebRTC:Viewer] Consumer track: kind=${track.kind} id=${track.id} enabled=${track.enabled} readyState=${track.readyState}`);

        const stream = remoteStreamRef.current ?? new MediaStream();
        remoteStreamRef.current = stream;
        stream.addTrack(track);
        console.log(`[WebRTC:Viewer] Track added. Video tracks: ${stream.getVideoTracks().length}, Audio tracks: ${stream.getAudioTracks().length}`);

        if (remoteVideoRef.current) {
          remoteVideoRef.current.srcObject = stream;
          console.log("[WebRTC:Viewer] MediaStream attached to <video> element");

          remoteVideoRef.current.play()
            .then(() => {
              console.log("[WebRTC:Viewer] video.play() succeeded ✓");
              setMutedByAutoplay(false);
            })
            .catch((err: Error) => {
              console.warn("[WebRTC:Viewer] video.play() blocked by autoplay policy:", err.message, "— muting and retrying");
              if (remoteVideoRef.current) {
                remoteVideoRef.current.muted = true;
                setMutedByAutoplay(true);
                remoteVideoRef.current.play()
                  .then(() => console.log("[WebRTC:Viewer] video.play() succeeded after muting ✓"))
                  .catch((e2: Error) => console.error("[WebRTC:Viewer] video.play() failed even muted:", e2.message));
              }
            });
        }

        if (kind === "video") setStreamReady(true);
      } catch (err) {
        console.error("[WebRTC:Viewer] consumeProducer error:", err);
      }
    },
    [roomId, emitAsync]
  );

  /* ─── VIEWER: setup consumer transport ───────────────────────────────── */
  const setupConsumerTransport = useCallback(
    async (device: Device) => {
      console.log("[WebRTC:Viewer] Creating consumer transport...");
      const tParams = await emitAsync<{
        id: string;
        iceParameters: object;
        iceCandidates: object[];
        dtlsParameters: object;
      }>("create-consumer-transport", { roomId });
      console.log("[WebRTC:Viewer] Consumer transport params received:", tParams.id);

      const transport = device.createRecvTransport(tParams as never);
      consumerTransportRef.current = transport;

      transport.on("connect", ({ dtlsParameters }, callback, errback) => {
        console.log("[WebRTC:Viewer] Consumer transport DTLS connecting...");
        emitAsync("connect-consumer-transport", { roomId, dtlsParameters })
          .then(() => { console.log("[WebRTC:Viewer] Consumer transport DTLS connected ✓"); callback(); })
          .catch((err) => { console.error("[WebRTC:Viewer] Consumer transport DTLS failed:", err); errback(err); });
      });

      transport.on("connectionstatechange", (state) => {
        console.log("[WebRTC:Viewer] Consumer transport ICE/connection state:", state);
        if (state === "failed") console.error("[WebRTC:Viewer] ICE connection FAILED");
        if (state === "connected") console.log("[WebRTC:Viewer] ICE connected ✓");
      });

      return transport;
    },
    [roomId, emitAsync]
  );

  /* ─── HOST: dedicated recv transport for listening to viewer voice chat ── */
  const setupHostConsumerTransport = useCallback(
    async (device: Device) => {
      console.log("[VoiceChat:Host] Creating host consumer transport...");
      const tParams = await emitAsync<{
        id: string;
        iceParameters: object;
        iceCandidates: object[];
        dtlsParameters: object;
      }>("create-host-consumer-transport", { roomId });

      const transport = device.createRecvTransport(tParams as never);
      hostConsumerTransportRef.current = transport;

      transport.on("connect", ({ dtlsParameters }, callback, errback) => {
        emitAsync("connect-host-consumer-transport", { roomId, dtlsParameters })
          .then(() => { console.log("[VoiceChat:Host] Consumer transport DTLS connected ✓"); callback(); })
          .catch((err) => { console.error("[VoiceChat:Host] Consumer transport DTLS failed:", err); errback(err); });
      });

      transport.on("connectionstatechange", (state) => {
        console.log("[VoiceChat:Host] Consumer transport ICE/connection state:", state);
      });
    },
    [roomId, emitAsync]
  );

  const consumeViewerAudio = useCallback(
    async (producerId: string, peerId: string, username: string) => {
      const device = deviceRef.current;
      const transport = hostConsumerTransportRef.current;
      if (!device || !transport) {
        console.warn("[VoiceChat:Host] Cannot consume — device or transport not ready");
        return;
      }
      try {
        const params = await emitAsync<{
          id: string;
          producerId: string;
          kind: string;
          rtpParameters: object;
        }>("consume-viewer-audio", { roomId, producerId, rtpCapabilities: device.rtpCapabilities });

        const consumer = await transport.consume(params as never);
        hostVoiceConsumersRef.current.set(peerId, consumer);
        console.log(`[VoiceChat:Host] Consuming ${username}'s voice: consumerId=${consumer.id}`);

        const stream = new MediaStream([consumer.track]);
        const audioEl = new Audio();
        audioEl.srcObject = stream;
        audioEl.autoplay = true;
        void audioEl.play().catch((err) => console.warn("[VoiceChat:Host] audio.play() blocked:", err.message));
        hostVoiceAudioElsRef.current.set(peerId, audioEl);

        consumer.on("transportclose", () => {
          hostVoiceConsumersRef.current.delete(peerId);
          hostVoiceAudioElsRef.current.get(peerId)?.pause();
          hostVoiceAudioElsRef.current.delete(peerId);
        });
        consumer.track.addEventListener("ended", () => {
          hostVoiceAudioElsRef.current.get(peerId)?.pause();
          hostVoiceAudioElsRef.current.delete(peerId);
          hostVoiceConsumersRef.current.delete(peerId);
        });
      } catch (err) {
        console.error("[VoiceChat:Host] consumeViewerAudio error:", err);
      }
    },
    [roomId, emitAsync]
  );

  /* ─── VIEWER: join / leave voice chat ────────────────────────────────── */
  const joinVoiceChat = useCallback(async () => {
    const device = deviceRef.current;
    if (!device || voiceChatActive || voiceChatConnecting) return;
    setVoiceChatConnecting(true);
    try {
      console.log("[VoiceChat:Viewer] Requesting mic access...");
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      voiceStreamRef.current = stream;

      const tParams = await emitAsync<{
        id: string;
        iceParameters: object;
        iceCandidates: object[];
        dtlsParameters: object;
      }>("create-viewer-producer-transport", { roomId });

      const transport = device.createSendTransport(tParams as never);
      voiceProducerTransportRef.current = transport;

      transport.on("connect", ({ dtlsParameters }, callback, errback) => {
        emitAsync("connect-viewer-producer-transport", { roomId, dtlsParameters })
          .then(() => callback())
          .catch((err) => errback(err));
      });

      transport.on("produce", async ({ rtpParameters }, callback, errback) => {
        try {
          const { id } = await emitAsync<{ id: string }>("produce-viewer-audio", { roomId, rtpParameters });
          callback({ id });
        } catch (err) {
          errback(err as Error);
        }
      });

      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error("No microphone track available");

      const producer = await transport.produce({ track });
      voiceProducerRef.current = producer;
      setVoiceChatActive(true);
      setVoiceChatMuted(false);
      console.log("[VoiceChat:Viewer] Joined voice chat ✓ producerId =", producer.id);
    } catch (err) {
      console.error("[VoiceChat:Viewer] joinVoiceChat failed:", err);
      voiceStreamRef.current?.getTracks().forEach((t) => t.stop());
      voiceStreamRef.current = null;
    } finally {
      setVoiceChatConnecting(false);
    }
  }, [roomId, emitAsync, voiceChatActive, voiceChatConnecting]);

  const leaveVoiceChat = useCallback(() => {
    voiceProducerRef.current?.close();
    voiceProducerRef.current = null;
    voiceProducerTransportRef.current?.close();
    voiceProducerTransportRef.current = null;
    voiceStreamRef.current?.getTracks().forEach((t) => t.stop());
    voiceStreamRef.current = null;
    setVoiceChatActive(false);
    setVoiceChatMuted(false);
    console.log("[VoiceChat:Viewer] Left voice chat");
  }, []);

  const toggleVoiceMute = useCallback(() => {
    const next = !voiceChatMuted;
    voiceStreamRef.current?.getAudioTracks().forEach((t) => { t.enabled = !next; });
    void (next ? voiceProducerRef.current?.pause() : voiceProducerRef.current?.resume());
    setVoiceChatMuted(next);
  }, [voiceChatMuted]);

  /* ─── Main effect: socket + WebRTC setup ─────────────────────────────── */
  useEffect(() => {
    if (!roomId) return;
    const sock = getSocket();

    const onConnect = async () => {
      console.log("[Socket] Connected:", sock.id);
      setConnected(true);
      const hostSecret = isHost
        ? (localStorage.getItem(`livestream_secret_${roomId}`) ?? undefined)
        : undefined;
      sock.emit(
        "join-room",
        { roomId, username, peerId: sock.id, isHost, hostSecret },
        async (res: { success: boolean; error?: string; role?: "host" | "viewer" }) => {
          if (!res.success) {
            setError(res.error ?? "Failed to join room");
            return;
          }
          console.log("[Socket] join-room ack: role =", res.role);

          try {
            console.log("[WebRTC] Fetching router RTP capabilities...");
            const caps = await emitAsync<RtpCapabilities>(
              "get-router-rtp-capabilities",
              { roomId }
            );
            console.log("[WebRTC] Device loading with router caps...");
            const device = new Device();
            await device.load({ routerRtpCapabilities: caps });
            deviceRef.current = device;
            console.log("[WebRTC] Device loaded ✓ codecs:", device.rtpCapabilities.codecs?.map(c => c.mimeType).join(", "));

            if (isHost) {
              console.log("[WebRTC:Host] Getting camera + mic...");
              const stream = await navigator.mediaDevices.getUserMedia({
                video: { facingMode, width: { ideal: 1280 }, height: { ideal: 720 } },
                audio: { echoCancellation: true, noiseSuppression: true },
              });
              console.log("[WebRTC:Host] getUserMedia ✓ video:", stream.getVideoTracks()[0]?.label, "audio:", stream.getAudioTracks()[0]?.label);
              localStreamRef.current = stream;
              if (localVideoRef.current) {
                localVideoRef.current.srcObject = stream;
              }
              await startProducing(stream, device);
              await setupHostConsumerTransport(device);
            } else {
              console.log("[WebRTC:Viewer] Setting up viewer...");
              await setupConsumerTransport(device);
              console.log("[WebRTC:Viewer] Fetching existing producers...");
              const existing = await emitAsync<Array<{ id: string; kind: string }>>(
                "get-room-producers",
                { roomId }
              );
              console.log("[WebRTC:Viewer] Existing producers:", existing.length, existing.map(p => `${p.kind}:${p.id.slice(0,8)}`).join(", "));
              for (const { id, kind } of existing) {
                await consumeProducer(id, kind as "video" | "audio");
              }
              if (existing.length === 0) {
                console.log("[WebRTC:Viewer] No producers yet — waiting for new-producer event...");
              }
            }
          } catch (err) {
            console.error("[WebRTC] Setup failed:", err);
            setError(`Setup failed: ${(err as Error).message}`);
          }
        }
      );
    };

    const onDisconnect = (reason: string) => {
      console.warn("[Socket] Disconnected:", reason);
      setConnected(false);
    };

    const onNewProducer = async ({
      producerId,
      kind,
    }: {
      producerId: string;
      kind: "video" | "audio";
    }) => {
      console.log("[WebRTC:Viewer] new-producer event:", kind, producerId);
      if (!isHost) {
        await consumeProducer(producerId, kind);
      }
    };

    const onChatMessage = (msg: ChatMsg) => {
      setMessages((prev) => [...prev, msg]);
    };

    const onEmojiReaction = ({ emoji }: { emoji: string }) => {
      const id = Math.random().toString(36).slice(2);
      const x = 10 + Math.random() * 80;
      setEmojis((prev) => [...prev, { id, emoji, x }]);
      setTimeout(() => setEmojis((prev) => prev.filter((e) => e.id !== id)), 3000);
    };

    const onStreamEnded = () => {
      // Host deliberately ended stream — they navigate away in handleEndStream, skip overlay
      if (!isHost) setStreamEnded(true);
    };

    const onViewerJoined = ({ viewerCount }: { viewerCount: number }) => {
      setLiveViewerCount(viewerCount);
    };

    const onViewerLeft = ({ viewerCount }: { viewerCount: number }) => {
      setLiveViewerCount(viewerCount);
    };

    const onViewerAudioProducer = async ({
      producerId,
      peerId,
      username: viewerUsername,
    }: {
      producerId: string;
      peerId: string;
      username: string;
    }) => {
      console.log("[VoiceChat:Host] Viewer joined voice chat:", viewerUsername);
      if (isHost) await consumeViewerAudio(producerId, peerId, viewerUsername);
    };

    sock.on("connect", onConnect);
    sock.on("disconnect", onDisconnect);
    sock.on("new-producer", onNewProducer);
    sock.on("chat-message", onChatMessage);
    sock.on("emoji-reaction", onEmojiReaction);
    sock.on("stream-ended", onStreamEnded);
    sock.on("viewer-joined", onViewerJoined);
    sock.on("viewer-left", onViewerLeft);
    sock.on("viewer-audio-producer", onViewerAudioProducer);

    if (sock.connected) onConnect();

    return () => {
      sock.off("connect", onConnect);
      sock.off("disconnect", onDisconnect);
      sock.off("new-producer", onNewProducer);
      sock.off("chat-message", onChatMessage);
      sock.off("emoji-reaction", onEmojiReaction);
      sock.off("stream-ended", onStreamEnded);
      sock.off("viewer-joined", onViewerJoined);
      sock.off("viewer-left", onViewerLeft);
      sock.off("viewer-audio-producer", onViewerAudioProducer);
      sock.emit("leave-room", { roomId, peerId: sock.id });

      /* Cleanup transports */
      producerTransportRef.current?.close();
      consumerTransportRef.current?.close();
      hostConsumerTransportRef.current?.close();
      voiceProducerTransportRef.current?.close();
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      voiceStreamRef.current?.getTracks().forEach((t) => t.stop());
      hostVoiceAudioElsRef.current.forEach((el) => el.pause());
      hostVoiceAudioElsRef.current.clear();
      hostVoiceConsumersRef.current.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId]);

  /* ─── Camera switch ──────────────────────────────────────────────────── */
  const switchCamera = useCallback(async (target: "user" | "environment") => {
    if (flipping || target === facingMode) return;
    setFlipping(true);
    // NOTE: do NOT update facingMode state yet — only set it after a confirmed success

    try {
      console.log("[Camera] switchCamera requested:", target);
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cameras = devices.filter((d) => d.kind === "videoinput");
      console.log(`[Camera] Found ${cameras.length} camera(s):`, cameras.map((c, i) => `[${i}] ${c.label || "unlabeled"}`).join(", "));

      let targetDevice: MediaDeviceInfo | undefined;
      for (const cam of cameras) {
        const lbl = cam.label.toLowerCase();
        if (target === "user") {
          if (lbl.includes("front") || lbl.includes("user") || lbl.includes("selfie") || lbl.includes("facetime")) {
            targetDevice = cam; break;
          }
        } else {
          if (lbl.includes("back") || lbl.includes("rear") || lbl.includes("environment") || lbl.includes("wide") || lbl.includes("ultra")) {
            targetDevice = cam; break;
          }
        }
      }
      // Fallback by index: front = first camera, back = last camera
      if (!targetDevice) {
        targetDevice = target === "user" ? cameras[0] : cameras[cameras.length - 1];
        console.log("[Camera] No label match — falling back to index-based selection:", targetDevice?.label ?? "none");
      } else {
        console.log("[Camera] Matched by label:", targetDevice.label);
      }

      const constraints: MediaStreamConstraints = {
        video: targetDevice
          ? { deviceId: { exact: targetDevice.deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
          : { facingMode: target, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      };
      console.log("[Camera] getUserMedia constraints:", JSON.stringify(constraints.video));

      const newStream = await navigator.mediaDevices.getUserMedia(constraints);
      const newVideoTrack = newStream.getVideoTracks()[0];
      if (!newVideoTrack) throw new Error("No video track returned by getUserMedia");
      console.log("[Camera] New video track acquired:", newVideoTrack.label, "enabled:", newVideoTrack.enabled);

      /* Replace track in existing producer — viewers see the switch without reconnecting */
      if (videoProducerRef.current) {
        const oldTrackLabel = videoProducerRef.current.track?.label;
        await videoProducerRef.current.replaceTrack({ track: newVideoTrack });
        console.log("[Camera] producer.replaceTrack() done. Old:", oldTrackLabel, "→ New:", newVideoTrack.label);
      } else {
        console.warn("[Camera] No video producer to replace track on");
      }

      /* Swap track in local preview stream */
      const oldStream = localStreamRef.current;
      if (oldStream) {
        const oldTracks = oldStream.getVideoTracks();
        oldTracks.forEach((t) => { t.stop(); oldStream.removeTrack(t); });
        oldStream.addTrack(newVideoTrack);
        if (localVideoRef.current) localVideoRef.current.srcObject = oldStream;
        console.log("[Camera] Old track(s) stopped, new track attached to local preview");
      }

      // Only update facing-mode state after confirmed success
      setFacingMode(target);
      console.log("[Camera] Camera switch complete ✓", target);
    } catch (err) {
      console.error("[Camera] Camera switch FAILED:", err);
      // facingMode stays unchanged — label stays correct
    } finally {
      setFlipping(false);
    }
  }, [flipping, facingMode]);

  /* ─── Toggle mic ─────────────────────────────────────────────────────── */
  const toggleMic = useCallback(() => {
    const stream = localStreamRef.current;
    if (!stream) return;
    const next = !micEnabled;
    stream.getAudioTracks().forEach((t) => { t.enabled = next; });
    audioProducerRef.current?.[next ? "resume" : "pause"]();
    getSocket().emit("toggle-mic", { roomId, enabled: next });
    setMicEnabled(next);
  }, [micEnabled, roomId]);

  /* ─── Toggle camera ──────────────────────────────────────────────────── */
  const toggleCam = useCallback(() => {
    const stream = localStreamRef.current;
    if (!stream) return;
    const next = !camEnabled;
    stream.getVideoTracks().forEach((t) => { t.enabled = next; });
    videoProducerRef.current?.[next ? "resume" : "pause"]();
    getSocket().emit("toggle-camera", { roomId, enabled: next });
    setCamEnabled(next);
  }, [camEnabled, roomId]);

  /* ─── Recording ──────────────────────────────────────────────────────── */
  const startRecording = useCallback(() => {
    /* Host records local stream; viewer records remote stream */
    const stream = isHost ? localStreamRef.current : remoteStreamRef.current;
    if (!stream) return;

    recordingChunksRef.current = [];
    setRecordingBlob(null);

    const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp9,opus")
      ? "video/webm;codecs=vp9,opus"
      : MediaRecorder.isTypeSupported("video/webm")
      ? "video/webm"
      : "video/mp4";

    const recorder = new MediaRecorder(stream, { mimeType });
    mediaRecorderRef.current = recorder;

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) recordingChunksRef.current.push(e.data);
    };

    recorder.onstop = () => {
      const blob = new Blob(recordingChunksRef.current, { type: mimeType });
      setRecordingBlob(blob);
    };

    recorder.start(1000); // collect chunks every second
    setRecording(true);
  }, [isHost]);

  const stopRecording = useCallback(() => {
    mediaRecorderRef.current?.stop();
    setRecording(false);
  }, []);

  const downloadRecording = useCallback(() => {
    if (!recordingBlob) return;
    const url = URL.createObjectURL(recordingBlob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `stream-${roomId}-${Date.now()}.webm`;
    a.click();
    URL.revokeObjectURL(url);
  }, [recordingBlob, roomId]);

  /* ─── Chat ───────────────────────────────────────────────────────────── */
  const sendChat = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      if (!chatInput.trim()) return;
      getSocket().emit("chat-message", {
        roomId,
        username,
        message: chatInput.trim(),
        timestamp: new Date().toISOString(),
      });
      setChatInput("");
    },
    [chatInput, roomId, username]
  );

  /* ─── Emoji ──────────────────────────────────────────────────────────── */
  const sendEmoji = useCallback(
    (emoji: string) => {
      getSocket().emit("react-emoji", { roomId, emoji });
    },
    [roomId]
  );

  /* ─── End / leave ────────────────────────────────────────────────────── */
  const handleEndStream = useCallback(() => {
    stopRecording();
    endRoom.mutate(
      { roomId },
      {
        onSuccess: () => {
          getSocket().emit("host-end-stream", { roomId });
          localStreamRef.current?.getTracks().forEach((t) => t.stop());
          setLocation("/");
        },
      }
    );
  }, [roomId, endRoom, setLocation, stopRecording]);

  const handleLeave = useCallback(() => {
    stopRecording();
    getSocket().emit("leave-room", { roomId, peerId: getSocket().id });
    setLocation("/");
  }, [roomId, setLocation, stopRecording]);

  /* ─── Fullscreen + orientation ───────────────────────────────────────── */
  useEffect(() => {
    const onFsChange = () => {
      const active = !!document.fullscreenElement;
      setIsFullscreen(active);
      if (!active) {
        setOrientation(null);
        try { screen.orientation.unlock(); } catch { /* ignore */ }
      }
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    if (!document.fullscreenElement) {
      await videoAreaRef.current?.requestFullscreen({ navigationUI: "hide" });
    } else {
      await document.exitFullscreen();
    }
  }, []);

  const lockOrientation = useCallback(async (type: "portrait" | "landscape") => {
    try {
      const orient = screen.orientation as ScreenOrientation & { lock?: (t: string) => Promise<void> };
      await orient.lock?.(type);
      setOrientation(type);
    } catch {
      /* Some browsers/desktops don't support orientation lock — silently ignore */
    }
  }, []);

  /* ─── Share URL ──────────────────────────────────────────────────────── */
  const shareUrl = window.location.href;
  const copyLink = () => navigator.clipboard.writeText(shareUrl);

  /* ─── Render guards ──────────────────────────────────────────────────── */
  if (roomLoading) {
    return (
      <div className="h-screen w-full flex items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-4">
          <div className="w-8 h-8 border-2 border-primary border-t-transparent rounded-full animate-spin" />
          <p className="text-muted-foreground">Loading room…</p>
        </div>
      </div>
    );
  }

  if (!room) {
    return (
      <div className="h-screen w-full flex items-center justify-center bg-background flex-col gap-4">
        <p className="text-xl font-semibold">Room not found</p>
        <Button onClick={() => setLocation("/")}>Go Home</Button>
      </div>
    );
  }

  /* ─── Main UI ────────────────────────────────────────────────────────── */
  // Prefer live socket-based count; fall back to REST poll while socket hasn't reported yet
  const viewerCount = liveViewerCount ?? viewerCountData?.count ?? room.viewerCount ?? 0;

  return (
    <div className="h-[100dvh] w-full bg-background flex flex-col md:flex-row overflow-hidden">

      {/* ── Main video area ── */}
      <div ref={videoAreaRef} className="flex-1 relative bg-black flex items-center justify-center overflow-hidden">

        {/* Floating emoji reactions */}
        {emojis.map((e) => (
          <div
            key={e.id}
            className="absolute bottom-20 text-3xl pointer-events-none z-30 animate-bounce"
            style={{ left: `${e.x}%` }}
          >
            {e.emoji}
          </div>
        ))}

        {/* Top bar */}
        <div className="absolute top-4 left-4 z-10 flex gap-2 items-center">
          <Badge variant="destructive" className="animate-pulse flex items-center gap-1.5 px-3 py-1 text-xs font-bold">
            <span className="w-2 h-2 rounded-full bg-white inline-block" /> LIVE
          </Badge>
          <Badge className="bg-black/60 border border-white/10 text-white flex items-center gap-1.5 px-3 py-1">
            <Users className="w-3.5 h-3.5" /> {viewerCount}
          </Badge>
          {isHost && !streamReady && !error && (
            <Badge className="bg-yellow-500/20 text-yellow-300 border border-yellow-500/30 px-3 py-1">
              <div className="w-3 h-3 border border-yellow-300 border-t-transparent rounded-full animate-spin mr-1.5 inline-block" />
              Starting…
            </Badge>
          )}
          {error && (
            <Badge className="bg-red-500/20 text-red-300 border border-red-500/30 px-3 py-1 text-xs max-w-[200px] truncate">
              {error}
            </Badge>
          )}
        </div>

        {/* Host name + fullscreen controls */}
        <div className="absolute top-4 right-4 z-10 flex items-center gap-2">
          <span className="text-white/70 text-sm font-medium bg-black/40 px-3 py-1 rounded-full backdrop-blur">
            {room.hostName}
          </span>
          {/* Orientation buttons — only useful once in fullscreen */}
          {isFullscreen && (
            <>
              <button
                onClick={() => lockOrientation("portrait")}
                title="Portrait"
                className={`p-1.5 rounded-full backdrop-blur transition ${orientation === "portrait" ? "bg-primary text-white" : "bg-black/40 text-white/70 hover:text-white hover:bg-black/60"}`}
              >
                <Smartphone className="w-4 h-4" />
              </button>
              <button
                onClick={() => lockOrientation("landscape")}
                title="Landscape"
                className={`p-1.5 rounded-full backdrop-blur transition ${orientation === "landscape" ? "bg-primary text-white" : "bg-black/40 text-white/70 hover:text-white hover:bg-black/60"}`}
              >
                <Monitor className="w-4 h-4" />
              </button>
            </>
          )}
          <button
            onClick={toggleFullscreen}
            title={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
            className="p-1.5 rounded-full bg-black/40 text-white/70 hover:text-white hover:bg-black/60 backdrop-blur transition"
          >
            {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
          </button>
        </div>

        {/* HOST: local preview */}
        {isHost && (
          <video
            ref={localVideoRef}
            autoPlay
            playsInline
            muted
            className="w-full h-full object-contain"
            style={{ transform: facingMode === "user" ? "scaleX(-1)" : "none" }}
          />
        )}

        {/* VIEWER: remote stream */}
        {!isHost && (
          <>
            <video
              ref={remoteVideoRef}
              autoPlay
              playsInline
              className="w-full h-full object-contain"
            />
            {!streamReady && !streamEnded && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-zinc-900/90 z-20">
                <div className="w-10 h-10 border-2 border-primary border-t-transparent rounded-full animate-spin mb-4" />
                <p className="text-muted-foreground">Connecting to stream…</p>
              </div>
            )}
          </>
        )}

        {/* Stream ended overlay */}
        {streamEnded && (
          <div className="absolute inset-0 z-50 bg-black/95 flex flex-col items-center justify-center gap-6 p-6 text-center">
            <div className="w-16 h-16 rounded-full bg-red-500/20 flex items-center justify-center">
              <VideoOff className="w-8 h-8 text-red-400" />
            </div>
            <h2 className="text-3xl font-bold">Stream Ended</h2>
            <p className="text-muted-foreground">This broadcast has ended.</p>
            <Button onClick={() => setLocation("/")} size="lg" className="px-8">
              Return Home
            </Button>
          </div>
        )}

        {/* Bottom control bar */}
        <div className="absolute bottom-0 left-0 right-0 z-10 p-4 bg-gradient-to-t from-black/80 via-black/40 to-transparent">
          {/* Emoji quick-react */}
          <div className="flex gap-2 justify-center mb-3">
            {["🔥", "❤️", "😂", "👏", "🎉", "😮"].map((em) => (
              <button
                key={em}
                onClick={() => sendEmoji(em)}
                className="text-xl hover:scale-125 transition-transform"
              >
                {em}
              </button>
            ))}
          </div>

          {/* Single horizontally scrollable row — never wraps on mobile */}
          <div
            className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-hide"
            style={{ scrollbarWidth: "none", WebkitOverflowScrolling: "touch" } as React.CSSProperties}
          >
            {/* Host-only controls */}
            {isHost && (
              <>
                <Button
                  variant="secondary"
                  size="icon"
                  onClick={toggleMic}
                  className={`rounded-full backdrop-blur flex-shrink-0 ${micEnabled ? "bg-white/10 hover:bg-white/20 text-white" : "bg-red-500/80 text-white"}`}
                  title={micEnabled ? "Mute mic" : "Unmute mic"}
                >
                  {micEnabled ? <Mic className="w-5 h-5" /> : <MicOff className="w-5 h-5" />}
                </Button>
                <Button
                  variant="secondary"
                  size="icon"
                  onClick={toggleCam}
                  className={`rounded-full backdrop-blur flex-shrink-0 ${camEnabled ? "bg-white/10 hover:bg-white/20 text-white" : "bg-red-500/80 text-white"}`}
                  title={camEnabled ? "Turn off camera" : "Turn on camera"}
                >
                  {camEnabled ? <Video className="w-5 h-5" /> : <CameraOff className="w-5 h-5" />}
                </Button>
                {/* Camera switch pill */}
                <div className="flex items-center bg-black/40 backdrop-blur rounded-full border border-white/10 overflow-hidden flex-shrink-0">
                  <button
                    onClick={() => switchCamera("user")}
                    disabled={flipping}
                    className={`px-3 py-1.5 text-xs font-semibold transition-all flex items-center gap-1 whitespace-nowrap ${
                      facingMode === "user" ? "bg-primary text-white" : "text-white/60 hover:text-white hover:bg-white/10"
                    }`}
                  >
                    {flipping && facingMode !== "environment" ? <RefreshCw className="w-3 h-3 animate-spin" /> : null}
                    Front
                  </button>
                  <span className="w-px h-4 bg-white/10" />
                  <button
                    onClick={() => switchCamera("environment")}
                    disabled={flipping}
                    className={`px-3 py-1.5 text-xs font-semibold transition-all flex items-center gap-1 whitespace-nowrap ${
                      facingMode === "environment" ? "bg-primary text-white" : "text-white/60 hover:text-white hover:bg-white/10"
                    }`}
                  >
                    {flipping && facingMode !== "user" ? <RefreshCw className="w-3 h-3 animate-spin" /> : null}
                    Back
                  </button>
                </div>
              </>
            )}

            {/* Viewer-only: voice chat join/leave + mute */}
            {!isHost && (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={voiceChatConnecting}
                  onClick={voiceChatActive ? leaveVoiceChat : joinVoiceChat}
                  className={`rounded-full backdrop-blur text-xs flex-shrink-0 whitespace-nowrap ${
                    voiceChatActive ? "bg-primary text-white hover:bg-primary/90" : "bg-white/10 hover:bg-white/20 text-white"
                  }`}
                  title={voiceChatActive ? "Leave voice chat" : "Join voice chat"}
                >
                  <Headphones className="w-3.5 h-3.5 mr-1.5" />
                  {voiceChatConnecting ? "Connecting…" : voiceChatActive ? "Leave Voice" : "Join Voice"}
                </Button>
                {voiceChatActive && (
                  <Button
                    variant="secondary"
                    size="icon"
                    onClick={toggleVoiceMute}
                    className={`rounded-full backdrop-blur flex-shrink-0 ${voiceChatMuted ? "bg-red-500/80 text-white" : "bg-white/10 hover:bg-white/20 text-white"}`}
                    title={voiceChatMuted ? "Unmute" : "Mute"}
                  >
                    {voiceChatMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
                  </Button>
                )}
              </>
            )}

            {/* Record / Stop / Save */}
            {!recording ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={startRecording}
                disabled={!streamReady}
                className="rounded-full bg-white/10 hover:bg-white/20 text-white backdrop-blur text-xs flex-shrink-0 whitespace-nowrap"
              >
                <Circle className="w-3 h-3 mr-1.5 text-red-400 fill-red-400" />
                Record
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                onClick={stopRecording}
                className="rounded-full bg-red-600/80 hover:bg-red-600 text-white text-xs animate-pulse flex-shrink-0 whitespace-nowrap"
              >
                <Square className="w-3 h-3 mr-1.5 fill-white" />
                Stop
              </Button>
            )}
            {recordingBlob && !recording && (
              <Button
                variant="secondary"
                size="sm"
                onClick={downloadRecording}
                className="rounded-full bg-green-600/80 hover:bg-green-600 text-white text-xs flex-shrink-0 whitespace-nowrap"
              >
                <Download className="w-3 h-3 mr-1.5" />
                Save
              </Button>
            )}

            {/* Fullscreen */}
            <button
              onClick={toggleFullscreen}
              title={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
              className="p-2 rounded-full bg-black/40 text-white/70 hover:text-white hover:bg-black/60 backdrop-blur transition flex-shrink-0"
            >
              {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
            </button>

            {/* Share */}
            <Dialog>
              <DialogTrigger asChild>
                <Button
                  variant="secondary"
                  size="sm"
                  className="rounded-full bg-white/10 hover:bg-white/20 text-white backdrop-blur border-white/10 flex-shrink-0 whitespace-nowrap"
                >
                  <Share2 className="w-4 h-4 mr-1.5" />
                  Share
                </Button>
              </DialogTrigger>
                <DialogContent className="sm:max-w-md">
                  <DialogHeader>
                    <DialogTitle>Share Stream</DialogTitle>
                  </DialogHeader>
                  <div className="flex flex-col items-center gap-5 p-4">
                    <div className="bg-white p-4 rounded-xl">
                      <QRCodeSVG value={shareUrl} size={180} />
                    </div>
                    <div className="w-full flex gap-2">
                      <Input readOnly value={shareUrl} className="text-xs" />
                      <Button variant="secondary" size="sm" onClick={copyLink}>
                        Copy
                      </Button>
                    </div>
                    <div className="flex gap-2 flex-wrap justify-center">
                      {[
                        { label: "WhatsApp", color: "bg-green-600", url: `https://wa.me/?text=${encodeURIComponent("Watch live: " + shareUrl)}` },
                        { label: "Telegram", color: "bg-sky-500", url: `https://t.me/share/url?url=${encodeURIComponent(shareUrl)}` },
                        { label: "Email", color: "bg-purple-600", url: `mailto:?subject=Watch+Live&body=${encodeURIComponent(shareUrl)}` },
                      ].map(({ label, color, url }) => (
                        <a
                          key={label}
                          href={url}
                          target="_blank"
                          rel="noreferrer"
                          className={`${color} text-white text-xs font-semibold px-4 py-2 rounded-full hover:opacity-90 transition`}
                        >
                          {label}
                        </a>
                      ))}
                    </div>
                  </div>
                </DialogContent>
              </Dialog>

            {/* End Live / Leave — always visible, pinned at right */}
            {isHost ? (
              <Button
                variant="destructive"
                size="sm"
                className="rounded-full font-bold px-5 flex-shrink-0 whitespace-nowrap ml-auto"
                onClick={handleEndStream}
              >
                End Live
              </Button>
            ) : (
              <Button
                variant="destructive"
                size="icon"
                className="rounded-full flex-shrink-0 ml-auto"
                onClick={handleLeave}
              >
                <PhoneOff className="w-4 h-4" />
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* ── Right sidebar: chat ── */}
      <div className="w-full md:w-[360px] h-[38vh] md:h-full bg-card border-t md:border-t-0 md:border-l border-border flex flex-col">
        {/* Room title */}
        <div className="px-4 pt-4 pb-3 border-b border-border/50 flex-shrink-0">
          <h2 className="font-semibold text-base truncate">{room.title}</h2>
          <p className="text-xs text-muted-foreground mt-0.5">{room.hostName}</p>
        </div>

        {/* Messages */}
        <ScrollArea className="flex-1 px-4 py-3">
          <div className="space-y-3">
            {messages.length === 0 && (
              <p className="text-xs text-muted-foreground text-center py-4">
                No messages yet. Say something!
              </p>
            )}
            {messages.map((m) => (
              <div key={m.id} className="text-sm">
                <span className="font-bold text-primary mr-2">{m.username}</span>
                <span className="text-foreground/90 break-words">{m.message}</span>
              </div>
            ))}
          </div>
        </ScrollArea>

        {/* Chat input */}
        <div className="p-3 border-t border-border/50 bg-background/50 flex-shrink-0">
          <form onSubmit={sendChat} className="flex gap-2">
            <Input
              placeholder="Say something…"
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              className="bg-secondary/50 border-border/50 focus-visible:ring-primary text-sm"
              maxLength={200}
            />
            <Button type="submit" size="icon" disabled={!chatInput.trim()} className="flex-shrink-0">
              <Send className="w-4 h-4" />
            </Button>
          </form>
        </div>
      </div>

    </div>
  );
}
