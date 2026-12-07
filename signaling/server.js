import { WebSocketServer, WebSocket } from "ws";
import { randomUUID, createHmac } from "node:crypto";
import { createServer } from "node:http";
import { URL, fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import pg from "pg";
import { cleanText, isValidUsername, isValidEmail, isValidRoom, validatePassword, sanitizeInput } from './validation.js';

const { Pool } = pg;

const envFile = fileURLToPath(new URL('.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

// Configuration
const PORT = Number(process.env.PORT || 8787);
const JWT_SECRET = process.env.JWT_SECRET;
const DATABASE_URL = process.env.DATABASE_URL;
const NODE_ENV = process.env.NODE_ENV || 'development';
const LOG_LEVEL = process.env.LOG_LEVEL || 'info';

// Validation
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET must be set to a random value of at least 32 characters");
}
if (!DATABASE_URL) {
  throw new Error("DATABASE_URL is required (PostgreSQL)");
}

// Logger
const logger = {
  debug: (...args) => LOG_LEVEL === 'debug' && console.log('[DEBUG]', new Date().toISOString(), ...args),
  info: (...args) => ['debug', 'info'].includes(LOG_LEVEL) && console.log('[INFO]', new Date().toISOString(), ...args),
  warn: (...args) => console.warn('[WARN]', new Date().toISOString(), ...args),
  error: (...args) => console.error('[ERROR]', new Date().toISOString(), ...args),
};

// Database pool
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.PGSSL === "disable" ? false : { rejectUnauthorized: false },
  max: Number(process.env.DB_POOL_SIZE || 5),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

// Database initialization
await pool.query(`
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  username VARCHAR(24) NOT NULL,
  username_key VARCHAR(24) UNIQUE NOT NULL,
  email VARCHAR(254),
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS messages (
  id BIGSERIAL PRIMARY KEY,
  room_name VARCHAR(48) NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  username VARCHAR(24) NOT NULL,
  body VARCHAR(1000) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS messages_room_id_idx ON messages(room_name, id DESC);
CREATE INDEX IF NOT EXISTS users_email_idx ON users(email) WHERE email IS NOT NULL;
`);

logger.info('Database initialized successfully');

// Rate limiting
const authAttempts = new Map();
const wsRateLimits = new Map();
const AUTH_RATE_LIMIT = Number(process.env.AUTH_RATE_LIMIT || 12);
const AUTH_WINDOW_MS = Number(process.env.AUTH_WINDOW_MS || 900000); // 15 minutes
const WS_RATE_LIMIT = Number(process.env.WS_MESSAGE_RATE_LIMIT || 100);
const WS_RATE_WINDOW_MS = Number(process.env.WS_RATE_WINDOW_MS || 10000); // 10 seconds

// Cleanup old rate limit entries
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of authAttempts) {
    if (now - entry.started > AUTH_WINDOW_MS) authAttempts.delete(ip);
  }
  for (const [id, entry] of wsRateLimits) {
    if (now - entry.started > WS_RATE_WINDOW_MS) wsRateLimits.delete(id);
  }
}, 5 * 60 * 1000).unref();

function allowAuthAttempt(ip) {
  const now = Date.now();
  const entry = authAttempts.get(ip);
  if (!entry || now - entry.started > AUTH_WINDOW_MS) {
    authAttempts.set(ip, { started: now, count: 1 });
    return true;
  }
  if (entry.count >= AUTH_RATE_LIMIT) return false;
  entry.count++;
  return true;
}

function allowWSMessage(wsId) {
  const now = Date.now();
  const entry = wsRateLimits.get(wsId);
  if (!entry || now - entry.started > WS_RATE_WINDOW_MS) {
    wsRateLimits.set(wsId, { started: now, count: 1 });
    return true;
  }
  if (entry.count >= WS_RATE_LIMIT) return false;
  entry.count++;
  return true;
}

// HTTP Server
const server = createServer(async (req, res) => {
  const origin = req.headers.origin || "";
  const allowed = (process.env.ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean);
  
  // CORS handling
  if (!allowed.length || allowed.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin || "*");
  }
  res.setHeader("Vary", "Origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Access-Control-Allow-Headers", "content-type,authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const json = (status, data) => {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    });
    res.end(JSON.stringify(data));
  };

  try {
    // Health check
    if (url.pathname === "/health") {
      return json(200, {
        ok: true,
        service: "nexus-signaling",
        version: "0.4.0",
        timestamp: new Date().toISOString()
      });
    }

    // ICE configuration
    if (url.pathname === "/api/ice" && req.method === "GET") {
      const user = verifyToken(req.headers.authorization?.replace(/^Bearer\s+/i, ""));
      if (!user) return json(401, { error: "Требуется вход" });

      const iceServers = [{
        urls: (process.env.STUN_URLS || "stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302")
          .split(",").map(x => x.trim()).filter(Boolean)
      }];

      if (process.env.TURN_SECRET && process.env.TURN_URLS) {
        const expiry = Math.floor(Date.now() / 1000) + 6 * 60 * 60;
        const username = `${expiry}:nexus`;
        const credential = createHmac("sha1", process.env.TURN_SECRET).update(username).digest("base64");
        iceServers.push({
          urls: process.env.TURN_URLS.split(",").map(x => x.trim()).filter(Boolean),
          username,
          credential
        });
      }

      logger.debug('ICE config requested by user:', user.username);
      return json(200, { iceServers });
    }

    // Register
    if (url.pathname === "/api/register" && req.method === "POST") {
      if (!allowAuthAttempt(req.socket.remoteAddress || 'unknown')) {
        logger.warn('Rate limit exceeded for registration:', req.socket.remoteAddress);
        return json(429, { error: "Слишком много попыток. Подожди 15 минут" });
      }

      try {
        const body = await readBody(req);
        const username = cleanText(body.username, 24);
        const email = body.email ? cleanText(body.email, 254).toLowerCase() : null;
        const password = String(body.password || "");

        if (!isValidUsername(username)) {
          return json(400, { error: "Никнейм: 3–24 символа, латиница, цифры и _" });
        }

        if (email && !isValidEmail(email)) {
          return json(400, { error: "Некорректный email адрес" });
        }

        if (!validatePassword(password)) {
          return json(400, { 
            error: "Пароль должен содержать от 10 до 128 символов и не быть слишком простым" 
          });
        }

        const hash = await bcrypt.hash(password, 12);
        const id = randomUUID();

        await pool.query(
          "INSERT INTO users(id,username,username_key,email,password_hash) VALUES($1,$2,$3,$4,$5)",
          [id, username, username.toLowerCase(), email, hash]
        );

        logger.info('New user registered:', username);
        return json(201, authResponse({ id, username }));

      } catch (e) {
        if (e.code === "23505") {
          return json(409, { error: "Такой никнейм уже занят" });
        }
        if (e.statusCode) {
          return json(e.statusCode, {
            error: e.message === 'Invalid JSON' ? 'Некорректный JSON' : 'Слишком большой запрос'
          });
        }
        logger.error("Registration error:", e);
        return json(500, { error: "Не удалось создать аккаунт" });
      }
    }

    // Login
    if (url.pathname === "/api/login" && req.method === "POST") {
      if (!allowAuthAttempt(req.socket.remoteAddress || 'unknown')) {
        logger.warn('Rate limit exceeded for login:', req.socket.remoteAddress);
        return json(429, { error: "Слишком много попыток. Подожди 15 минут" });
      }

      try {
        const body = await readBody(req);
        const key = cleanText(body.username, 24).toLowerCase();
        const result = await pool.query(
          "SELECT id,username,password_hash FROM users WHERE username_key=$1",
          [key]
        );

        const user = result.rows[0];
        if (!user || !(await bcrypt.compare(String(body.password || ""), user.password_hash))) {
          logger.warn('Failed login attempt for:', key);
          return json(401, { error: "Неверный никнейм или пароль" });
        }

        // Update last seen
        await pool.query("UPDATE users SET last_seen = NOW() WHERE id = $1", [user.id]);

        logger.info('User logged in:', user.username);
        return json(200, authResponse(user));

      } catch (e) {
        if (e.statusCode) {
          return json(e.statusCode, {
            error: e.message === 'Invalid JSON' ? 'Некорректный JSON' : 'Слишком большой запрос'
          });
        }
        logger.error("Login error:", e);
        return json(500, { error: "Ошибка входа" });
      }
    }

    // Current user info
    if (url.pathname === "/api/me" && req.method === "GET") {
      const user = verifyToken(req.headers.authorization?.replace(/^Bearer\s+/i, ""));
      return user ? json(200, { user }) : json(401, { error: "Требуется вход" });
    }

    json(404, { error: "Not found" });

  } catch (error) {
    logger.error('HTTP request error:', error);
    json(500, { error: "Internal server error" });
  }
});

function authResponse(user) {
  const token = jwt.sign(
    { sub: user.id, username: user.username },
    JWT_SECRET,
    { expiresIn: "30d", issuer: "nexus" }
  );
  return { token, user: { id: user.id, username: user.username } };
}

function verifyToken(token) {
  try {
    const d = jwt.verify(token, JWT_SECRET, { issuer: "nexus" });
    return { id: d.sub, username: d.username };
  } catch {
    return null;
  }
}

async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 16384) {
      const e = new Error("Payload too large");
      e.statusCode = 413;
      throw e;
    }
  }
  try {
    return JSON.parse(raw || "{}");
  } catch {
    const e = new Error("Invalid JSON");
    e.statusCode = 400;
    throw e;
  }
}

// WebSocket Server
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
const rooms = new Map();

function send(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch (e) {
      logger.error('WebSocket send error:', e);
    }
  }
}

function broadcast(room, payload, exceptId = null) {
  for (const peer of room.values()) {
    if (peer.id !== exceptId) send(peer.ws, payload);
  }
}

// WebSocket upgrade handling
server.on("upgrade", (req, socket, head) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }

    const origin = req.headers.origin || "";
    const allowed = (process.env.ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean);
    
    if (origin && allowed.length && !allowed.includes(origin)) {
      logger.warn('WebSocket upgrade rejected - invalid origin:', origin);
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    const user = verifyToken(url.searchParams.get("token"));
    if (!user) {
      logger.warn('WebSocket upgrade rejected - invalid token');
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, ws => {
      ws.user = user;
      wss.emit("connection", ws, req);
    });

  } catch (error) {
    logger.error('WebSocket upgrade error:', error);
    socket.destroy();
  }
});

// WebSocket connection handling
wss.on("connection", ws => {
  ws.id = randomUUID();
  ws.room = null;
  ws.isAlive = true;
  ws.lastChatAt = 0;
  ws.joinedAt = Date.now();

  logger.debug('WebSocket connected:', ws.user.username, ws.id);

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", async raw => {
    try {
      // Rate limiting
      if (!allowWSMessage(ws.id)) {
        send(ws, { type: "error", message: "Слишком много сообщений. Подожди немного" });
        return;
      }

      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        logger.warn('Invalid WebSocket message from:', ws.user.username);
        return;
      }

      if (!msg || typeof msg.type !== "string") return;

      // Join room
      if (msg.type === "join") {
        const roomName = cleanText(msg.room, 48);
        if (!isValidRoom(roomName)) {
          return send(ws, {
            type: "error",
            message: "Название комнаты: 2–48 символов (латиница, цифры, _ и -)"
          });
        }

        if (ws.room) {
          return send(ws, { type: "error", message: "Ты уже находишься в комнате" });
        }

        if (!rooms.has(roomName)) rooms.set(roomName, new Map());
        const room = rooms.get(roomName);

        if (room.size >= 8) {
          return send(ws, { type: "error", message: "В комнате достигнут лимит 8 участников" });
        }

        const peers = [...room.values()].map(p => ({
          id: p.id,
          name: p.user.username,
          mic: p.mic,
          sharing: p.sharing
        }));

        ws.room = roomName;
        ws.mic = false;
        ws.sharing = false;
        room.set(ws.id, { id: ws.id, user: ws.user, ws, mic: false, sharing: false });

        let history;
        try {
          history = await pool.query(
            "SELECT id,username,body,created_at FROM messages WHERE room_name=$1 ORDER BY id DESC LIMIT 100",
            [roomName]
          );
        } catch (e) {
          logger.error('Database error loading history:', e);
          leaveRoom(ws);
          throw e;
        }

        if (ws.readyState !== WebSocket.OPEN) {
          leaveRoom(ws);
          return;
        }

        send(ws, {
          type: "joined",
          id: ws.id,
          room: roomName,
          peers,
          history: history.rows.reverse().map(m => ({
            id: m.id,
            name: m.username,
            text: m.body,
            at: m.created_at
          }))
        });

        broadcast(room, {
          type: "peer-joined",
          id: ws.id,
          name: ws.user.username,
          mic: false,
          sharing: false
        }, ws.id);

        broadcast(room, { type: "system", text: `${ws.user.username} подключился` });
        logger.info('User joined room:', ws.user.username, roomName);
        return;
      }

      const room = ws.room && rooms.get(ws.room);
      if (!room) return;

      // WebRTC signaling
      if (msg.type === "signal") {
        const target = room.get(String(msg.to));
        if (!target || !msg.data || typeof msg.data !== "object") return;
        send(target.ws, { type: "signal", from: ws.id, data: msg.data });
        return;
      }

      // Chat message
      if (msg.type === "chat") {
        const now = Date.now();
        if (now - ws.lastChatAt < 450) return;
        ws.lastChatAt = now;

        const body = sanitizeInput(msg.text, 1000);
        if (!body) return;

        try {
          const result = await pool.query(
            "INSERT INTO messages(room_name,user_id,username,body) VALUES($1,$2,$3,$4) RETURNING id,created_at",
            [ws.room, ws.user.id, ws.user.username, body]
          );

          broadcast(room, {
            type: "chat",
            id: ws.user.id,
            name: ws.user.username,
            text: body,
            at: result.rows[0].created_at,
            messageId: result.rows[0].id
          });

        } catch (e) {
          logger.error('Message persistence error:', e);
          send(ws, { type: "error", message: "Не удалось сохранить сообщение" });
        }
        return;
      }

      // State update (mic/sharing)
      if (msg.type === "state") {
        const peer = room.get(ws.id);
        if (!peer) return;
        peer.mic = !!msg.mic;
        peer.sharing = !!msg.sharing;
        broadcast(room, {
          type: "state",
          id: ws.id,
          mic: peer.mic,
          sharing: peer.sharing
        }, ws.id);
        return;
      }

      // Leave room
      if (msg.type === "leave") {
        leaveRoom(ws);
        return;
      }

    } catch (e) {
      logger.error('WebSocket message error:', e);
      send(ws, { type: 'error', message: 'Внутренняя ошибка сервера' });
      if (ws.room) leaveRoom(ws);
    }
  });

  ws.on("close", () => {
    logger.debug('WebSocket disconnected:', ws.user.username, ws.id);
    leaveRoom(ws);
    wsRateLimits.delete(ws.id);
  });

  ws.on("error", error => {
    logger.error('WebSocket error:', ws.user.username, error);
  });
});

function leaveRoom(ws) {
  if (!ws.room) return;
  const roomName = ws.room;
  const room = rooms.get(roomName);

  if (room) {
    room.delete(ws.id);
    broadcast(room, { type: "peer-left", id: ws.id });
    broadcast(room, { type: "system", text: `${ws.user.username} отключился` });
    
    if (!room.size) {
      rooms.delete(roomName);
      logger.debug('Room deleted (empty):', roomName);
    }
  }

  ws.room = null;
}

// Heartbeat
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      logger.debug('Terminating inactive WebSocket:', ws.user?.username);
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

wss.on("close", () => {
  clearInterval(heartbeat);
});

// Graceful shutdown
let isShuttingDown = false;

async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info(`${signal} received, starting graceful shutdown...`);

  // Close WebSocket server
  logger.info('Closing WebSocket connections...');
  for (const ws of wss.clients) {
    send(ws, { type: "system", text: "Сервер перезагружается. Переподключение через несколько секунд..." });
    ws.close(1012, "Server restarting");
  }

  // Close HTTP server
  server.close(() => {
    logger.info('HTTP server closed');
  });

  // Close database pool
  try {
    await pool.end();
    logger.info('Database pool closed');
  } catch (e) {
    logger.error('Error closing database pool:', e);
  }

  setTimeout(() => {
    logger.info('Shutdown complete');
    process.exit(0);
  }, 2000);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

// Start server
server.listen(PORT, "0.0.0.0", () => {
  logger.info(`NEXUS server listening on port ${PORT} (${NODE_ENV})`);
  logger.info('WebSocket server ready at /ws');
  logger.info('Health check available at /health');
});

// Handle uncaught errors
process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception:', error);
  gracefulShutdown('uncaughtException');
});

process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled rejection at:', promise, 'reason:', reason);
});

export { server, pool, wss };
