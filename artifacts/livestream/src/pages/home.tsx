import { useState } from "react";
import { useLocation } from "wouter";
import { useCreateRoom, useListActiveRooms } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Video, Plus, Play, Users } from "lucide-react";

export default function Home() {
  const [, setLocation] = useLocation();
  const [username, setUsername] = useState(() => localStorage.getItem("livestream_username") || "");
  const [title, setTitle] = useState("");
  
  const createRoom = useCreateRoom();
  const { data: activeRooms, isLoading: loadingRooms } = useListActiveRooms();

  const handleStartStream = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !title.trim()) return;
    
    localStorage.setItem("livestream_username", username);
    
    createRoom.mutate(
      { data: { hostName: username, title } },
      {
        onSuccess: (room) => {
          localStorage.setItem(`livestream_host_${room.id}`, "true");
          // Store the one-time secret so the socket server can verify host identity
          if (room.hostSecret) {
            localStorage.setItem(`livestream_secret_${room.id}`, room.hostSecret);
          }
          setLocation(`/live/${room.id}?host=true`);
        }
      }
    );
  };

  return (
    <div className="min-h-screen bg-background relative overflow-hidden flex flex-col items-center justify-center p-4">
      {/* Decorative background glow */}
      <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[800px] h-[800px] bg-primary/20 rounded-full blur-[120px] pointer-events-none" />

      <div className="z-10 w-full max-w-5xl grid grid-cols-1 md:grid-cols-2 gap-12 items-center">
        {/* Left Column: Hero & Form */}
        <div className="flex flex-col gap-8">
          <div>
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-primary/10 border border-primary/20 text-primary mb-6">
              <span className="relative flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-primary opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2 w-2 bg-primary"></span>
              </span>
              <span className="text-xs font-semibold tracking-wide uppercase">LiveStream Beta</span>
            </div>
            <h1 className="text-5xl md:text-7xl font-bold tracking-tight mb-4">
              Broadcast your <span className="text-transparent bg-clip-text bg-gradient-to-r from-primary to-purple-400">energy.</span>
            </h1>
            <p className="text-muted-foreground text-lg max-w-md">
              A premium, low-latency live streaming platform. Create a room and go live instantly.
            </p>
          </div>

          <Card className="bg-card/50 backdrop-blur-xl border-border/50">
            <CardContent className="p-6">
              <form onSubmit={handleStartStream} className="flex flex-col gap-4">
                <div className="space-y-2">
                  <label className="text-sm font-medium">Your Name</label>
                  <Input 
                    placeholder="Enter your name" 
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    className="bg-background/50"
                    data-testid="input-username"
                    required
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium">Stream Title</label>
                  <Input 
                    placeholder="What's happening?" 
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    className="bg-background/50"
                    data-testid="input-title"
                    required
                  />
                </div>
                <Button 
                  type="submit" 
                  size="lg" 
                  className="w-full font-bold mt-2" 
                  disabled={createRoom.isPending}
                  data-testid="button-submit"
                >
                  {createRoom.isPending ? "Starting..." : "Go Live Now"}
                </Button>
              </form>
            </CardContent>
          </Card>
        </div>

        {/* Right Column: Active Streams */}
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <h2 className="text-xl font-semibold flex items-center gap-2">
              <Video className="w-5 h-5 text-primary" />
              Live Now
            </h2>
          </div>

          {loadingRooms ? (
            <div className="grid gap-4">
              {[1, 2, 3].map(i => (
                <div key={i} className="h-24 rounded-lg bg-card/50 animate-pulse" />
              ))}
            </div>
          ) : activeRooms?.length === 0 ? (
            <div className="text-center p-12 rounded-xl border border-dashed border-border/50 bg-card/20">
              <Video className="w-12 h-12 text-muted-foreground/50 mx-auto mb-4" />
              <p className="text-muted-foreground">No active streams right now.</p>
              <p className="text-sm text-muted-foreground/70">Be the first to go live!</p>
            </div>
          ) : (
            <div className="grid gap-4">
              {activeRooms?.map(room => (
                <Card key={room.id} className="bg-card/50 border-border/50 hover:border-primary/50 transition-colors cursor-pointer" onClick={() => setLocation(`/live/${room.id}`)}>
                  <CardContent className="p-4 flex items-center gap-4">
                    <div className="w-16 h-16 rounded-lg bg-primary/20 flex items-center justify-center shrink-0 relative overflow-hidden">
                      <div className="absolute inset-0 bg-gradient-to-br from-primary/40 to-transparent opacity-50" />
                      <Play className="w-6 h-6 text-primary ml-1" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <h3 className="font-semibold truncate">{room.title}</h3>
                      <p className="text-sm text-muted-foreground truncate">{room.hostName}</p>
                    </div>
                    <div className="flex items-center gap-1.5 text-xs font-medium bg-secondary px-2.5 py-1 rounded-full shrink-0">
                      <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
                      {room.viewerCount}
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
