import express from "express";
import cors from "cors";
import helmet from "helmet";
import multer from "multer";
import { WebSocketServer } from "ws";
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import {
  backendHealth, createSession, deleteSession, getSession, installApk,
  listSessions, screenshot, sendKey, startSession, stopSession
} from "./session-manager.js";

const app = express();
const server = createServer(app);
const port = Number(process.env.PORT || 8787);
const apiToken = process.env.GTV_API_TOKEN || "";
const allowedOrigins = (process.env.CORS_ORIGINS || "").split(",").map(v => v.trim()).filter(Boolean);
const uploadDir = path.resolve(process.env.UPLOAD_DIR || "/tmp/googletv-uploads");
const upload = multer({
  dest: uploadDir,
  limits: { fileSize: Number(process.env.MAX_APK_BYTES || 500 * 1024 * 1024) },
  fileFilter: (_req, file, cb) => cb(null, file.originalname.toLowerCase().endsWith(".apk"))
});

await mkdir(uploadDir, { recursive: true });

app.disable("x-powered-by");
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("Origin is not allowed by CORS."));
  }
}));
app.use(express.json({ limit: "32kb" }));

function safeEqual(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
function authenticate(req, res, next) {
  if (!apiToken) return res.status(503).json({ error: "Backend is not configured: set GTV_API_TOKEN." });
  const supplied = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!safeEqual(supplied, apiToken)) return res.status(401).json({ error: "Unauthorized." });
  // A single configured token is a private beta gate, not multi-user identity.
  req.ownerId = "private-beta";
  next();
}
function ownedSession(req, res, next) {
  const session = getSession(req.params.id, req.ownerId);
  if (!session) return res.status(404).json({ error: "Session not found." });
  req.session = session;
  next();
}

app.get("/health", async (_req, res) => {
  try { res.json(await backendHealth()); }
  catch (error) { res.status(503).json({ ok: false, error: error.message }); }
});

app.use("/api", authenticate);
app.get("/api/sessions", (req, res) => res.json({ sessions: listSessions(req.ownerId) }));
app.post("/api/sessions", async (req, res) => {
  try {
    const session = await createSession(req.ownerId);
    res.status(201).json({ session });
  } catch (error) {
    res.status(502).json({ error: "Android TV session failed to start.", detail: error.message });
  }
});
app.get("/api/sessions/:id", ownedSession, (req, res) => res.json({ session: {
  id: req.session.id, status: req.session.status, createdAt: req.session.createdAt, image: req.session.image
} }));
app.post("/api/sessions/:id/stop", ownedSession, async (req, res) => {
  try { await stopSession(req.params.id, req.ownerId); res.json({ ok: true, status: "stopped" }); }
  catch (error) { res.status(502).json({ error: error.message }); }
});
app.post("/api/sessions/:id/start", ownedSession, async (req, res) => {
  try { res.json({ session: await startSession(req.params.id, req.ownerId) }); }
  catch (error) { res.status(502).json({ error: error.message }); }
});
app.delete("/api/sessions/:id", ownedSession, async (req, res) => {
  try { await deleteSession(req.params.id, req.ownerId); res.status(204).end(); }
  catch (error) { res.status(502).json({ error: error.message }); }
});
app.post("/api/sessions/:id/keys", ownedSession, async (req, res) => {
  const keyCode = Number(req.body?.keyCode);
  try { await sendKey(req.params.id, req.ownerId, keyCode); res.json({ ok: true }); }
  catch (error) { res.status(400).json({ error: error.message }); }
});
app.post("/api/sessions/:id/apks", ownedSession, upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Upload one .apk file using multipart field 'file'." });
  try {
    const output = await installApk(req.params.id, req.ownerId, req.file.path);
    res.json({ ok: true, output });
  } catch (error) {
    res.status(502).json({ error: "APK installation failed.", detail: error.message });
  } finally {
    if (req.file?.path) await rm(req.file.path, { force: true }).catch(() => {});
  }
});
app.get("/api/sessions/:id/screenshot", ownedSession, async (req, res) => {
  try {
    const png = await screenshot(req.params.id, req.ownerId);
    res.type("png").set("Cache-Control", "no-store").send(png);
  } catch (error) { res.status(502).json({ error: error.message }); }
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url, "http://localhost");
  const match = url.pathname.match(/^\/api\/sessions\/([a-f0-9-]+)\/screen$/i);
  const token = url.searchParams.get("token") || "";
  if (!match || !apiToken || !safeEqual(token, apiToken) || !getSession(match[1], "private-beta")) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, ws => {
    ws.sessionId = match[1];
    wss.emit("connection", ws);
  });
});

// Preview transport: JPEG/PNG frames over WebSocket. This is a functional
// low-rate preview path; production-grade low-latency audio/video should use WebRTC.
wss.on("connection", ws => {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || ws.readyState !== ws.OPEN) return;
    busy = true;
    try {
      const png = await screenshot(ws.sessionId, "private-beta");
      if (ws.readyState === ws.OPEN) ws.send(png);
    } catch { ws.close(1011, "Screen capture failed"); }
    finally { busy = false; }
  }, 1000);
  ws.on("close", () => clearInterval(timer));
});

app.use((error, _req, res, _next) => {
  res.status(400).json({ error: error.message || "Bad request." });
});

server.listen(port, "0.0.0.0", () => {
  console.log(`GoogleTV-Web cloud backend listening on :${port}`);
});
