/**
 * server/server.js
 * Lightweight, zero-dependency WebSocket relay server for Nexus Campus (HSTU RPG).
 * Uses only built-in Node.js modules (http + crypto) so it runs free on Render,
 * Railway, Fly.io, Oracle Cloud, or locally without extra packages.
 *
 * Run locally:  node server/server.js
 * Default port: process.env.PORT || 8765
 */

const http = require("node:http");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT || 8765);
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_CHAT_LEN = 100;
const CHAT_COOLDOWN_MS = 750;

/** @type {Map<string, { id: string, name: string, campus_id: string, x: number, y: number, facing: string, anim: string, lastChatMs: number, send: (obj: object) => void, close: () => void }>} */
const peers = new Map();
let nextSerial = 1001;

// Sanitize player display name to printable English characters (2-16 chars)
function sanitizeName(raw) {
  const cleaned = String(raw || "")
    .replace(/[^A-Za-z0-9 _-]/g, "")
    .trim()
    .slice(0, 16);
  return cleaned.length >= 2 ? cleaned : "";
}

// Enforce English-only printable ASCII for chat messages
function isValidEnglishChat(raw) {
  const text = String(raw || "").trim();
  if (!text || text.length > MAX_CHAT_LEN) return false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 || code > 126) return false;
  }
  return true;
}

// Pick a unique name if another student already uses that exact name
function ensureUniqueName(baseName) {
  const taken = new Set(Array.from(peers.values()).map((p) => p.name.toLowerCase()));
  if (!taken.has(baseName.toLowerCase())) return baseName;
  for (let i = 2; i < 999; i++) {
    const candidate = `${baseName.slice(0, 13)}_${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${baseName.slice(0, 11)}_${nextSerial}`;
}

function broadcast(campusId, payload, excludeId = null) {
  for (const [pid, peer] of peers.entries()) {
    if (pid !== excludeId && peer.campus_id === campusId) {
      peer.send(payload);
    }
  }
}

// Encode a single WebSocket text/control frame (RFC 6455, server -> client unmasked)
function encodeFrame(opcode, dataBuffer) {
  const len = dataBuffer.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, dataBuffer]);
}

const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, online: peers.size }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end(`Nexus Campus HSTU Multiplayer Server running (${peers.size} online)\n`);
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }

  const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "\r\n",
    ].join("\r\n")
  );

  let peerId = "";
  let rxBuffer = Buffer.alloc(0);
  let closed = false;

  const sendJson = (obj) => {
    if (closed || socket.destroyed) return;
    socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8")));
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (peerId && peers.has(peerId)) {
      const leaving = peers.get(peerId);
      peers.delete(peerId);
      broadcast(leaving.campus_id, { type: "peer_left", id: peerId }, peerId);
      console.log(`[-] ${leaving.name} (${peerId}) disconnected. Online: ${peers.size}`);
    }
  };

  socket.on("close", cleanup);
  socket.on("error", cleanup);

  socket.on("data", (chunk) => {
    rxBuffer = Buffer.concat([rxBuffer, chunk]);
    while (rxBuffer.length >= 2) {
      const byte0 = rxBuffer[0];
      const byte1 = rxBuffer[1];
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (rxBuffer.length < 4) return;
        payloadLen = rxBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (rxBuffer.length < 10) return;
        payloadLen = Number(rxBuffer.readBigUInt64BE(2));
        offset = 10;
      }

      if (payloadLen > 32768) {
        socket.destroy();
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (rxBuffer.length < offset + maskLen + payloadLen) return;

      let payload = Buffer.alloc(payloadLen);
      if (masked) {
        const mask = rxBuffer.subarray(offset, offset + 4);
        const data = rxBuffer.subarray(offset + 4, offset + 4 + payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = data[i] ^ mask[i % 4];
        }
      } else {
        payload = rxBuffer.subarray(offset, offset + payloadLen);
      }

      rxBuffer = rxBuffer.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        // Close frame
        cleanup();
        socket.end(encodeFrame(0x8, Buffer.alloc(0)));
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        socket.write(encodeFrame(0xa, payload));
        continue;
      }
      if (opcode !== 0x1 && opcode !== 0x0) continue;

      let msg;
      try {
        msg = JSON.parse(payload.toString("utf8"));
      } catch {
        continue;
      }

      handleMessage(msg);
    }
  });

  function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "join" && !peerId) {
      const clean = sanitizeName(msg.name);
      if (!clean) {
        sendJson({ type: "error", message: "Invalid English name (2-16 chars)." });
        return;
      }
      const uniqueName = ensureUniqueName(clean);
      peerId = `HSTU-${nextSerial++}`;
      const campusId = String(msg.campus_id || "hstu");

      const snapshot = [];
      for (const p of peers.values()) {
        if (p.campus_id === campusId) {
          snapshot.push({ id: p.id, name: p.name, x: p.x, y: p.y, facing: p.facing, anim: p.anim });
        }
      }

      const entry = {
        id: peerId,
        name: uniqueName,
        campus_id: campusId,
        x: Number(msg.x || 1184),
        y: Number(msg.y || 1872),
        facing: "down",
        anim: "idle_down",
        lastChatMs: 0,
        send: sendJson,
        close: () => socket.destroy(),
      };
      peers.set(peerId, entry);

      sendJson({ type: "welcome", id: peerId, name: uniqueName, peers: snapshot });
      broadcast(
        campusId,
        { type: "peer_joined", id: peerId, name: uniqueName, x: entry.x, y: entry.y, facing: entry.facing, anim: entry.anim },
        peerId
      );
      console.log(`[+] ${uniqueName} (${peerId}) joined ${campusId}. Online: ${peers.size}`);
      return;
    }

    if (!peerId || !peers.has(peerId)) return;
    const sender = peers.get(peerId);

    if (msg.type === "ping") {
      sendJson({ type: "pong" });
    } else if (msg.type === "move") {
      sender.x = Number(msg.x || sender.x);
      sender.y = Number(msg.y || sender.y);
      sender.facing = String(msg.facing || sender.facing).slice(0, 12);
      sender.anim = String(msg.anim || sender.anim).slice(0, 20);
      broadcast(
        sender.campus_id,
        { type: "state", id: peerId, x: sender.x, y: sender.y, facing: sender.facing, anim: sender.anim },
        peerId
      );
    } else if (msg.type === "chat") {
      const now = Date.now();
      if (now - sender.lastChatMs < CHAT_COOLDOWN_MS) return;
      if (!isValidEnglishChat(msg.text)) {
        sendJson({ type: "error", message: "Chat allows English text only (max 100 chars)." });
        return;
      }
      sender.lastChatMs = now;
      const text = String(msg.text).trim().slice(0, MAX_CHAT_LEN);
      broadcast(sender.campus_id, { type: "chat", id: peerId, name: sender.name, text }, null);
    }
  }
});

server.listen(PORT, () => {
  console.log(`Nexus Campus WebSocket server listening on ws://0.0.0.0:${PORT}`);
});
