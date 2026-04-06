import { getRedis } from "@/lib/redis";
import { z } from "zod";
import type { Lobby, Player } from "@/lib/types";

export const runtime = "nodejs";

const JoinSchema = z.object({ player: z.object({ id: z.string(), name: z.string().min(1).max(30).trim() }) });

export async function POST(
  req: Request,
  context: { params: Promise<{ lobbyId: string }> } | unknown,
) {
  const { lobbyId } = await (context as { params: Promise<{ lobbyId: string }> })
    .params;
  try {
    const json = await req.json();
    const parsed = JoinSchema.parse(json);

    const key = `lobby:${lobbyId}`;
    const redis = await getRedis();
    const str = await redis.get(key);
    const lobby = str ? (JSON.parse(str) as Lobby) : null;
    if (!lobby) {
      return new Response(JSON.stringify({ error: "Lobby expired or not found" }), {
        headers: { "content-type": "application/json" },
        status: 404,
      });
    }
    if (Date.now() > lobby.expiresAt) {
      return new Response(JSON.stringify({ error: "Lobby expired" }), {
        headers: { "content-type": "application/json" },
        status: 410,
      });
    }

    const exists = lobby.players.some((p) => p.id === parsed.player.id);
    const now = Date.now();
    lobby.lastSeen = lobby.lastSeen || {};
    lobby.lastSeen[parsed.player.id] = now;
    if (!exists) {
      const newPlayer: Player = { ...parsed.player, isObserver: true };
      lobby.players.push(newPlayer);
    }
    await redis.set(key, JSON.stringify(lobby));

    return new Response(JSON.stringify({ lobby }), {
      headers: { "content-type": "application/json" },
      status: 200,
    });
  } catch (err: unknown) {
    return new Response(
      JSON.stringify({ error: "Invalid request", detail: String(err) }),
      { headers: { "content-type": "application/json" }, status: 400 }
    );
  }
}
