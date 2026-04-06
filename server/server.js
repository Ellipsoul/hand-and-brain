/* eslint-disable @typescript-eslint/no-require-imports */
/*
 * Custom Next.js + WebSocket server (development)
 * Starts Next.js HTTP server and upgrades /api/ws to a WS server.
 */
const { parse } = require("node:url");
const { createServer } = require("node:http");
const next = require("next");
const { WebSocket, WebSocketServer } = require("ws");
const { createClient } = require("redis");
const path = require("path");
const { Chess } = require("chess.js");

// Load env (.env.local then .env)
try {
  const dotenv = require("dotenv");
  const root = process.cwd();
  dotenv.config({ path: path.join(root, ".env.local") });
  dotenv.config({ path: path.join(root, ".env") });
} catch {}

const dev = process.env.NODE_ENV !== "production";
const port = process.env.PORT ? Number(process.env.PORT) : 3000;
const host = process.env.NODE_ENV === "production" ? "0.0.0.0" : "localhost";
if (process.env.NODE_ENV === "production" && !process.env.ALLOWED_ORIGINS) {
  console.error("ALLOWED_ORIGINS must be set in production");
  process.exit(1);
}
const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS?.split(",") ||
  ["http://localhost:3000"];

const nextApp = next({ dev });
const handle = nextApp.getRequestHandler();

const REDIS_URL = process.env.REDIS_URL;
if (!REDIS_URL) {
  console.error("REDIS_URL not set");
  process.exit(1);
}

const redis = createClient({ url: REDIS_URL });
redis.on("error", (err) => console.error("Redis error", err));

// Graceful shutdown handler
let server;
process.on("SIGTERM", () => {
  console.log("SIGTERM received, starting graceful shutdown...");
  if (server) {
    server.close(() => {
      console.log("HTTP server closed.");
      redis.quit().then(() => {
        console.log("Redis connection closed.");
        process.exit(0);
      });
    });
  }
});

process.on("SIGINT", () => {
  console.log("SIGINT received, starting graceful shutdown...");
  if (server) {
    server.close(() => {
      console.log("HTTP server closed.");
      redis.quit().then(() => {
        console.log("Redis connection closed.");
        process.exit(0);
      });
    });
  }
});

function now() {
  return Date.now();
}
async function getLobby(lobbyId) {
  const key = `lobby:${lobbyId}`;
  const str = await redis.get(key);
  return str ? JSON.parse(str) : null;
}
async function setLobby(lobby) {
  const key = `lobby:${lobby.id}`;
  await redis.set(key, JSON.stringify(lobby), { EX: 60 * 60 });
}
function roleKeyFromSelection(sel) {
  const { team, role } = sel;
  if (team === "WHITE" && role === "HAND") return "whiteHand";
  if (team === "WHITE" && role === "BRAIN") return "whiteBrain";
  if (team === "BLACK" && role === "HAND") return "blackHand";
  return "blackBrain";
}

nextApp.prepare().then(async () => {
  await redis.connect();

  // Create bare server and attach a request listener to add a /health endpoint
  server = createServer();

  server.on("request", (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ status: "ok", timestamp: new Date().toISOString() }),
      );
      return;
    }
    handle(req, res, parse(req.url || "", true));
  });

  // ws server with noServer mode
  const wss = new WebSocketServer({ noServer: true });

  // Session and rooms
  const sessions = new Map(); // ws -> { lobbyId, playerId }
  const rooms = new Map(); // lobbyId -> Set<ws>
  // Pending clock timeouts: gameId -> NodeJS.Timeout
  const clockTimeouts = new Map();

  async function endByTimeout(gameId, lostSide) {
    const gameStr = await redis.get(`game:${gameId}`);
    if (!gameStr) return;
    const game = JSON.parse(gameStr);
    if (game.status !== "ACTIVE") return;
    const winner = lostSide === "WHITE" ? "BLACK" : "WHITE";
    game.status = winner === "WHITE" ? "WHITE_WON" : "BLACK_WON";
    game.result = winner === "WHITE" ? "1-0" : "0-1";
    game.resultReason = `${lostSide} lost on time`;
    game.clocks.runningFor = null;
    await redis.set(`game:${gameId}`, JSON.stringify(game), { EX: 60 * 60 });
    broadcastGame(game.lobbyId, game);
  }

  function scheduleClockTimeout(gameId, lostSide, remainingMs) {
    clearClockTimeout(gameId);
    const t = setTimeout(() => endByTimeout(gameId, lostSide), remainingMs);
    clockTimeouts.set(gameId, t);
  }

  function clearClockTimeout(gameId) {
    const t = clockTimeouts.get(gameId);
    if (t) { clearTimeout(t); clockTimeouts.delete(gameId); }
  }

  function joinRoom(lobbyId, ws) {
    if (!rooms.has(lobbyId)) rooms.set(lobbyId, new Set());
    rooms.get(lobbyId).add(ws);
  }
  function leaveRoom(lobbyId, ws) {
    const set = rooms.get(lobbyId);
    if (set) {
      set.delete(ws);
      if (set.size === 0) rooms.delete(lobbyId);
    }
  }
  function broadcastLobby(lobbyId, lobby) {
    const set = rooms.get(lobbyId);
    if (!set) return;
    const msg = JSON.stringify({ type: "lobby", lobby });
    for (const client of set) {
      if (client.readyState === WebSocket.OPEN) client.send(msg);
    }
  }
  function broadcastStart(lobbyId, gameId) {
    const set = rooms.get(lobbyId);
    if (!set) return;
    const msg = JSON.stringify({ type: "start", gameId });
    for (const client of set) {
      if (client.readyState === WebSocket.OPEN) client.send(msg);
    }
  }
  function broadcastGame(lobbyId, game) {
    const set = rooms.get(lobbyId);
    if (!set) return;
    const msg = JSON.stringify({ type: "game", game });
    for (const client of set) {
      if (client.readyState === WebSocket.OPEN) client.send(msg);
    }
  }
  function getNextActor(game) {
    // If no selectedPiece -> expecting HAND of game.turn,
    // else expecting BRAIN of game.turn
    const phase = game.selectedPiece ? "BRAIN" : "HAND";
    return `${game.turn}_${phase}`; // e.g., WHITE_HAND
  }

  wss.on("connection", (ws, req) => {
    // Check origin if specified
    if (process.env.NODE_ENV === "production" && ALLOWED_ORIGINS.length > 0) {
      const origin = req.headers.origin;
      if (!origin || !ALLOWED_ORIGINS.includes(origin)) {
        ws.close(1008, "Origin not allowed");
        return;
      }
    }

    // Set up ping/pong for keep-alive
    let pingInterval;
    const startPing = () => {
      pingInterval = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.ping();
        }
      }, 30000); // Ping every 30 seconds
    };

    ws.on("pong", () => {
      // Client responded to ping, connection is alive
    });

    ws.on("ping", () => {
      // Respond to client ping
      if (ws.readyState === WebSocket.OPEN) {
        ws.pong();
      }
    });

    startPing();

    ws.on("message", async (data) => {
      let msg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }

      // Handle WebSocket ping messages
      if (msg.type === "ping" || msg.event === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }

      if (msg.type === "join") {
        const { lobbyId, player } = msg;
        const lob = await getLobby(lobbyId);
        if (!lob) {
          ws.send(
            JSON.stringify({
              type: "error",
              error: "Lobby not found or expired",
            }),
          );
          return;
        }
        if (now() > lob.expiresAt) {
          ws.send(JSON.stringify({ type: "error", error: "Lobby expired" }));
          return;
        }
        const exists = lob.players.some((p) => p.id === player.id);
        if (!exists) {
          lob.players.push({
            id: player.id,
            name: player.name,
            isObserver: true,
          });
        }
        lob.lastSeen = lob.lastSeen || {};
        lob.lastSeen[player.id] = now();
        await setLobby(lob);

        sessions.set(ws, { lobbyId, playerId: player.id });
        joinRoom(lobbyId, ws);
        ws.send(JSON.stringify({ type: "joined", lobby: lob }));
        broadcastLobby(lobbyId, lob);
        return;
      }

      if (msg.type === "role") {
        const { selection } = msg; // {team, role} | null
        const sess = sessions.get(ws);
        if (!sess) return;
        const lob = await getLobby(sess.lobbyId);
        if (!lob) {
          ws.send(
            JSON.stringify({
              type: "error",
              error: "Lobby not found or expired",
            }),
          );
          return;
        }
        if (now() > lob.expiresAt) {
          ws.send(JSON.stringify({ type: "error", error: "Lobby expired" }));
          return;
        }
        lob.roles = lob.roles || {};
        lob.lastRoleChangeAt = lob.lastRoleChangeAt || {};
        const last = lob.lastRoleChangeAt[sess.playerId] ?? 0;
        if (now() - last < 3000) {
          ws.send(JSON.stringify({ type: "error", error: "Cooldown" }));
          return;
        }
        // remove previous role
        for (const k of Object.keys(lob.roles)) {
          if (lob.roles[k] === sess.playerId) lob.roles[k] = undefined;
        }
        if (selection) {
          const rk = roleKeyFromSelection(selection);
          const occ = lob.roles[rk];
          if (occ && occ !== sess.playerId) {
            ws.send(
              JSON.stringify({ type: "error", error: "Role already occupied" }),
            );
            return;
          }
          lob.roles[rk] = sess.playerId;
        }
        lob.lastRoleChangeAt[sess.playerId] = now();
        lob.lastSeen = lob.lastSeen || {};
        lob.lastSeen[sess.playerId] = now();
        await setLobby(lob);
        broadcastLobby(sess.lobbyId, lob);
        return;
      }

      if (msg.type === "start") {
        const sess = sessions.get(ws);
        if (!sess) return;
        const lob = await getLobby(sess.lobbyId);
        if (!lob) return;
        const hostId = lob.hostId || (lob.players[0] && lob.players[0].id);
        if (!hostId || hostId !== sess.playerId) {
          ws.send(
            JSON.stringify({ type: "error", error: "Only host can start" }),
          );
          return;
        }
        const roles = lob.roles || {};
        const filled = roles.whiteHand && roles.whiteBrain && roles.blackHand &&
          roles.blackBrain;
        if (!filled) {
          ws.send(
            JSON.stringify({
              type: "error",
              error: "All roles must be filled",
            }),
          );
          return;
        }
        // Persist game using lobbyId as gameId
        const gameId = sess.lobbyId;
        const chess = new Chess();
        const baseMs = (lob.baseTimeSeconds || 300) * 1000;
        const incrementSeconds = lob.incrementSeconds ?? 2;
        const game = {
          id: gameId,
          lobbyId: sess.lobbyId,
          fen: chess.fen(),
          moveNumber: 0,
          turn: "WHITE",
          selectedPiece: null,
          players: {
            whiteHand: roles.whiteHand,
            whiteBrain: roles.whiteBrain,
            blackHand: roles.blackHand,
            blackBrain: roles.blackBrain,
            observers: lob.players
              .map((p) => p.id)
              .filter((pid) =>
                ![
                  roles.whiteHand,
                  roles.whiteBrain,
                  roles.blackHand,
                  roles.blackBrain,
                ].includes(pid)
              ),
          },
          playerNames: Object.fromEntries(
            lob.players.map((p) => [p.id, p.name]),
          ),
          clocks: {
            whiteMs: baseMs,
            blackMs: baseMs,
            lastTickAt: Date.now(),
            runningFor: "WHITE",
          },
          incrementSeconds,
          createdAt: Date.now(),
          status: "ACTIVE",
          moves: [],
        };
        await redis.set(`game:${gameId}`, JSON.stringify(game), { EX: 24 * 60 * 60 });
        scheduleClockTimeout(gameId, "WHITE", baseMs);
        broadcastStart(sess.lobbyId, gameId);
        broadcastGame(sess.lobbyId, game);
        return;
      }

      if (msg.type === "joinGame") {
        const { gameId, player } = msg;
        const gameStr = await redis.get(`game:${gameId}`);
        if (!gameStr) {
          ws.send(JSON.stringify({ type: "error", error: "Game not found" }));
          return;
        }
        const game = JSON.parse(gameStr);
        // Associate this socket with the lobby room for realtime broadcasts
        joinRoom(game.lobbyId, ws);
        // Update session with lobby and player for permissions/orientation
        const prev = sessions.get(ws) || {};
        const playerId = player?.id || prev.playerId || "";
        sessions.set(ws, { ...prev, lobbyId: game.lobbyId, playerId, gameId });
        ws.send(JSON.stringify({ type: "game", game }));
        return;
      }

      if (msg.type === "selectPiece") {
        const { gameId, playerId, piece } = msg;
        const gameStr = await redis.get(`game:${gameId}`);
        if (!gameStr) return;
        const game = JSON.parse(gameStr);
        if (game.status && game.status !== "ACTIVE") {
          ws.send(JSON.stringify({ type: "error", error: "Game is over" }));
          return;
        }
        // Validate actor: must be HAND of current turn
        const expectedId = game.turn === "WHITE"
          ? game.players.whiteHand
          : game.players.blackHand;
        if (playerId !== expectedId) {
          ws.send(
            JSON.stringify({ type: "error", error: "Not your turn (hand)" }),
          );
          return;
        }
        if (game.selectedPiece) {
          ws.send(
            JSON.stringify({ type: "error", error: "Piece already selected" }),
          );
          return;
        }
        // piece must be one of KQRBNP
        const validPieces = ["K", "Q", "R", "B", "N", "P"];
        if (!validPieces.includes(piece)) {
          ws.send(JSON.stringify({ type: "error", error: "Invalid piece" }));
          return;
        }
        // Ensure there is at least one legal move for this piece type
        try {
          const chess = new Chess(game.fen);
          const legal = chess.moves({
            piece: piece.toLowerCase(),
            verbose: true,
          });
          if (!Array.isArray(legal) || legal.length === 0) {
            ws.send(
              JSON.stringify({
                type: "error",
                error: "No legal moves for selected piece",
              }),
            );
            return;
          }
        } catch (e) {
          console.error("[ws] chess moves error", e);
          ws.send(JSON.stringify({ type: "error", error: "Invalid game state" }));
          return;
        }
        game.selectedPiece = piece;
        await redis.set(`game:${gameId}`, JSON.stringify(game));
        // broadcast selection
        const lobId = game.lobbyId;
        const payload = {
          type: "pieceSelected",
          gameId,
          piece,
          nextActor: getNextActor(game),
        };
        const set = rooms.get(lobId);
        if (set) {
          for (const client of set) {
            if (client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify(payload));
            }
          }
        }
        return;
      }

      if (msg.type === "makeMove") {
        const { gameId, playerId, from, to, promotion } = msg;
        const gameStr = await redis.get(`game:${gameId}`);
        if (!gameStr) return;
        const game = JSON.parse(gameStr);
        if (game.status && game.status !== "ACTIVE") {
          ws.send(JSON.stringify({ type: "error", error: "Game is not active" }));
          return;
        }
        const brainId = game.turn === "WHITE"
          ? game.players.whiteBrain
          : game.players.blackBrain;
        if (playerId !== brainId) {
          ws.send(
            JSON.stringify({ type: "error", error: "Not your turn (brain)" }),
          );
          return;
        }
        if (!game.selectedPiece) {
          ws.send(
            JSON.stringify({
              type: "error",
              error: "Hand must select a piece first",
            }),
          );
          return;
        }
        // Validate move with chess.js and ensure moving piece matches selected type
        const chess = new Chess(game.fen);
        const pieceAtFrom = chess.get(from);
        if (!pieceAtFrom) {
          ws.send(
            JSON.stringify({ type: "error", error: "No piece at source" }),
          );
          return;
        }
        const expectedColor = game.turn === "WHITE" ? "w" : "b";
        if (pieceAtFrom.color !== expectedColor) {
          ws.send(JSON.stringify({ type: "error", error: "Wrong side piece" }));
          return;
        }
        // pieceAtFrom.type is lowercase; map to uppercase
        const typeUpper = pieceAtFrom.type.toUpperCase();
        if (typeUpper !== game.selectedPiece) {
          ws.send(
            JSON.stringify({
              type: "error",
              error: "Must move selected piece type",
            }),
          );
          return;
        }
        // Validate promotion piece if provided
        const validPromotion = ["q", "r", "b", "n"];
        if (promotion !== undefined && !validPromotion.includes(promotion)) {
          ws.send(JSON.stringify({ type: "error", error: "Invalid promotion piece" }));
          return;
        }
        const move = chess.move({ from, to, promotion });
        if (!move) {
          ws.send(JSON.stringify({ type: "error", error: "Illegal move" }));
          return;
        }
        // Tick clock: deduct elapsed time from the active side
        clearClockTimeout(gameId);
        const elapsed = Date.now() - (game.clocks.lastTickAt || Date.now());
        const activeSide = game.clocks.runningFor || game.turn;
        const activeMsKey = activeSide === "WHITE" ? "whiteMs" : "blackMs";
        game.clocks[activeMsKey] = Math.max(0, game.clocks[activeMsKey] - elapsed);

        // Update game
        game.fen = chess.fen();
        game.moveNumber = game.moveNumber + 1;
        game.selectedPiece = null;
        // Determine game end status and result
        let status = "ACTIVE";
        let result = undefined;
        let resultReason = undefined;
        // Check timeout before checkmate (elapsed may have pushed ms to 0)
        if (game.clocks[activeMsKey] === 0) {
          const winner = activeSide === "WHITE" ? "BLACK" : "WHITE";
          status = winner === "WHITE" ? "WHITE_WON" : "BLACK_WON";
          result = winner === "WHITE" ? "1-0" : "0-1";
          resultReason = `${activeSide} lost on time`;
        } else if (chess.isCheckmate()) {
          const sideToMove = chess.turn() === "w" ? "WHITE" : "BLACK"; // checkmated side
          const winner = sideToMove === "WHITE" ? "BLACK" : "WHITE";
          status = winner === "WHITE" ? "WHITE_WON" : "BLACK_WON";
          result = winner === "WHITE" ? "1-0" : "0-1";
          resultReason = "Checkmate";
        } else if (chess.isStalemate()) {
          status = "DRAW";
          result = "1/2-1/2";
          resultReason = "Stalemate";
        } else if (chess.isDraw()) {
          status = "DRAW";
          result = "1/2-1/2";
          if (chess.isThreefoldRepetition()) {
            resultReason = "Threefold repetition";
          } else if (chess.isInsufficientMaterial()) {
            resultReason = "Insufficient material";
          } else if (chess.isDrawByFiftyMoves()) {
            resultReason = "Fifty-move rule";
          } else resultReason = "Draw";
        } else {
          // game continues: toggle turn
          game.turn = game.turn === "WHITE" ? "BLACK" : "WHITE";
        }
        game.status = status;
        game.result = result;
        game.resultReason = resultReason;
        game.moves = Array.isArray(game.moves) ? game.moves : [];
        game.moves.push(move.san);

        // Update clock state
        if (status === "ACTIVE") {
          // Apply increment to the side that just moved
          const incMs = (game.incrementSeconds || 0) * 1000;
          game.clocks[activeMsKey] = game.clocks[activeMsKey] + incMs;
          // Switch clock to the next side
          const nextSide = activeSide === "WHITE" ? "BLACK" : "WHITE";
          game.clocks.runningFor = nextSide;
          game.clocks.lastTickAt = Date.now();
          // Schedule timeout for next side
          const nextMsKey = nextSide === "WHITE" ? "whiteMs" : "blackMs";
          scheduleClockTimeout(gameId, nextSide, game.clocks[nextMsKey]);
        } else {
          // Game over: stop the clock
          game.clocks.runningFor = null;
        }

        // Completed games get a shorter TTL (1 hour); active games keep 24 hours
        const gameTtl = status !== "ACTIVE" ? 60 * 60 : 24 * 60 * 60;
        await redis.set(`game:${gameId}`, JSON.stringify(game), { EX: gameTtl });
        broadcastGame(game.lobbyId, game);
        return;
      }

      if (msg.type === "heartbeat") {
        const sess = sessions.get(ws);
        if (!sess) return;
        const lob = await getLobby(sess.lobbyId);
        if (!lob) return;
        lob.lastSeen = lob.lastSeen || {};
        lob.lastSeen[sess.playerId] = now();
        await setLobby(lob);
        return;
      }
    });

    ws.on("close", async () => {
      // Clear ping interval
      if (pingInterval) {
        clearInterval(pingInterval);
      }

      const sess = sessions.get(ws);
      if (!sess) return;
      sessions.delete(ws);
      leaveRoom(sess.lobbyId, ws);
      const lob = await getLobby(sess.lobbyId);
      if (!lob) return;
      // remove player entirely and vacate roles
      lob.players = lob.players.filter((p) => p.id !== sess.playerId);
      if (lob.roles) {
        for (const k of Object.keys(lob.roles)) {
          if (lob.roles[k] === sess.playerId) lob.roles[k] = undefined;
        }
      }
      if (lob.lastSeen) delete lob.lastSeen[sess.playerId];
      await setLobby(lob);
      broadcastLobby(sess.lobbyId, lob);
    });

    ws.on("error", (error) => {
      console.error("WebSocket error:", error);
      // Clear ping interval
      if (pingInterval) {
        clearInterval(pingInterval);
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    const { pathname } = parse(req.url || "/", true);

    if (pathname === "/_next/webpack-hmr") {
      nextApp.getUpgradeHandler()(req, socket, head);
      return;
    }

    if (pathname === "/api/ws") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
      return;
    }

    socket.destroy();
  });

  server.listen(port, host, () => {
    console.log(`Server listening on http://${host}:${port}`);
    console.log(`Environment: ${process.env.NODE_ENV || "development"}`);
    console.log(`Allowed origins: ${(ALLOWED_ORIGINS || []).join(", ")}`);
  });
});
