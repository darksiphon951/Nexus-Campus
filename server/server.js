/**
 * server/server.js
 * Lightweight, zero-dependency WebSocket relay & arena server for Nexus Campus (HSTU RPG).
 * Supports two isolated online modes per campus:
 *   1. "roam"  - Peaceful campus roaming + English chat
 *   2. "brawl" - HSTU Brawl: melee PvP, stackable hovering ability coins, and Top 10 killboard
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
const BLOCKED_WORDS_RE = /\b(fuck|shit|bitch|asshole|bastard|dick|porn|nigger|faggot|cunt)\b/i;

// 32 verified collision-free walkable positions across road-accurate HSTU campus (1920x2560)
const WALKABLE_SPOTS = [
  [304, 480], [304, 752], [304, 912], [304, 1456], [304, 1952], [320, 2160],
  [480, 1760], [480, 2032], [592, 1760], [832, 1760], [1024, 1760], [1024, 2032],
  [1024, 2128], [1184, 1680], [1248, 1600], [1248, 1792], [1520, 1456], [1520, 1600],
  [1520, 1792], [1520, 2032], [1536, 2160], [1744, 2064], [1088, 1456], [1088, 1280],
  [1088, 912], [1456, 912], [1632, 848], [1632, 528], [720, 912], [624, 1280],
  [480, 560], [160, 1776],
];

// Central-south arena spawn spots near Main Gate / Academic-1 / TSC / Library
const BRAWL_SPAWN_SPOTS = [
  [1024, 2128], [1024, 2032], [1024, 1760], [1184, 1680],
  [1520, 2032], [1248, 1600], [832, 1760], [496, 1760],
];

// Ability coin definitions: weight controls rarity (immune appears much less often, lasts 5s)
const COIN_TYPES = [
  { type: "speed", weight: 3, durationMs: 10000 },
  { type: "heal", weight: 3, durationMs: 10000 },
  { type: "damage", weight: 3, durationMs: 10000 },
  { type: "rapid", weight: 3, durationMs: 10000 },
  { type: "lifesteal", weight: 2, durationMs: 10000 },
  { type: "reach", weight: 2, durationMs: 10000 },
  { type: "immune", weight: 1, durationMs: 5000 },
];
const MAX_ACTIVE_COINS = 18;
const BASE_HP = 100;
const BASE_DAMAGE = 20;
const BASE_REACH = 34;
const BASE_COOLDOWN_MS = 480;

const VALID_DEPTS = new Set([
  "PG", "Agri", "BBA", "ACC", "FIN", "MGT", "MKT",
  "Fish", "FBG", "FM", "FT", "AQ",
  "Vet", "MICRO", "PATH", "DPS", "ANH", "ASN", "GAB", "MSO", "PHARM",
  "Eng", "AIE", "FPP", "FET", "FSN", "ARCH", "CE", "ME",
  "Sci", "CHEM", "PHYS", "MATH", "STAT",
  "Soc", "ENG", "ECON", "SOC", "DEV",
  "CSE", "EEE", "ECE", "Guest"
]);
const VALID_WEAPONS = new Set(["fist", "bat", "bamboo"]);
const HOT_ZONES = [
  { name: "TSC Plaza", x: 1392, y: 2048 },
  { name: "Shaheed Minar", x: 1408, y: 1920 },
  { name: "Central Library", x: 1248, y: 1600 },
  { name: "Main Gate", x: 1024, y: 2128 },
];

const PM_REQ_TTL_MS = 4 * 60 * 1000;
const MAX_PM_NOTE_LEN = 20;
const MAX_PM_INBOX = 20;
const MAX_VOICE_ROOM_MEMBERS = 20;

const VOICE_ROOMS = new Map([
  ["tsc_adda", { id: "tsc_adda", name: "TSC Adda", members: new Set() }],
  ["hall_lounge", { id: "hall_lounge", name: "Hall Lounge", members: new Set() }],
  ["brawl_squad", { id: "brawl_squad", name: "Brawl Squad", members: new Set() }],
]);
const activeVoiceCalls = new Map(); // peerId -> partnerId

const peers = new Map();
const coins = new Map(); // coinId -> { id, type, x, y, durationMs }
const pmRequests = new Map(); // reqId -> { id, fromId, fromName, fromDept, toId, note, expiresAt, roomKey }
const pmPairs = new Set(); // sorted "idA|idB" pairs for accepted 1-to-1 chats
// Session killboard (keeps multiple entries per name across disconnects; resets on server restart)
const brawlRankings = new Map(); // sessionId -> { id, name, dept, kills }
const deptScores = new Map(); // dept -> total kills
let activeHotZone = null; // { name, x, y, expiresAt }

let nextSerial = 1001;
let nextCoinId = 1;
let nextPmReqId = 1;

function pairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function prunePmRequests(now = Date.now()) {
  for (const [reqId, req] of pmRequests.entries()) {
    if (req.expiresAt <= now || !peers.has(req.fromId) || !peers.has(req.toId)) {
      pmRequests.delete(reqId);
    }
  }
}

function getVoiceRoomsSnapshot() {
  const list = [];
  for (const room of VOICE_ROOMS.values()) {
    list.push({
      id: room.id,
      name: room.name,
      count: room.members.size,
      max: MAX_VOICE_ROOM_MEMBERS,
    });
  }
  return list;
}

function broadcastVoiceRooms() {
  const rooms = getVoiceRoomsSnapshot();
  for (const p of peers.values()) {
    p.send({ type: "voice_rooms", rooms });
  }
}

function leaveVoiceRoom(peerId) {
  for (const room of VOICE_ROOMS.values()) {
    if (room.members.has(peerId)) {
      room.members.delete(peerId);
      for (const mid of room.members) {
        const mp = peers.get(mid);
        if (mp) mp.send({ type: "voice_peer_left", room_id: room.id, peer_id: peerId });
      }
      broadcastVoiceRooms();
      return true;
    }
  }
  return false;
}

function endVoiceCall(peerId) {
  const partnerId = activeVoiceCalls.get(peerId);
  if (!partnerId) return;
  activeVoiceCalls.delete(peerId);
  activeVoiceCalls.delete(partnerId);
  const partner = peers.get(partnerId);
  if (partner) partner.send({ type: "voice_call_ended", peer_id: peerId });
}

function sanitizeName(raw) {
  const cleaned = String(raw || "").replace(/[^A-Za-z0-9 _-]/g, "").trim().slice(0, 16);
  if (cleaned.length < 2 || BLOCKED_WORDS_RE.test(cleaned)) return "";
  return cleaned;
}

function isValidEnglishChat(raw) {
  const text = String(raw || "").trim();
  if (!text || text.length > MAX_CHAT_LEN) return false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 || code > 126) return false;
  }
  return true;
}

function censorChat(text) {
  return text.replace(BLOCKED_WORDS_RE, (m) => "*".repeat(m.length));
}

function ensureUniqueName(baseName) {
  const taken = new Set(Array.from(peers.values()).map((p) => p.name.toLowerCase()));
  if (!taken.has(baseName.toLowerCase())) return baseName;
  for (let i = 2; i < 999; i++) {
    const candidate = `${baseName.slice(0, 13)}_${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${baseName.slice(0, 11)}_${nextSerial}`;
}

function broadcast(roomKey, payload, excludeId = null) {
  for (const [pid, peer] of peers.entries()) {
    if (pid !== excludeId && peer.room_key === roomKey) {
      peer.send(payload);
    }
  }
}

function pruneBuffs(peer, now = Date.now()) {
  if (!peer.buffs || peer.buffs.length === 0) return;
  peer.buffs = peer.buffs.filter((b) => b.expiresAt > now);
  const maxHp = getMaxHp(peer);
  peer.maxHp = maxHp;
  if (peer.hp > maxHp) peer.hp = maxHp;
}

function countBuff(peer, type) {
  if (!peer.buffs) return 0;
  let count = 0;
  for (const b of peer.buffs) {
    if (b.type === type) count++;
  }
  return count;
}

function getMaxHp(peer) {
  return BASE_HP + countBuff(peer, "heal") * 40;
}

function serializeBuffs(peer, now = Date.now()) {
  pruneBuffs(peer, now);
  return peer.buffs.map((b) => ({
    type: b.type,
    remaining_ms: Math.max(0, b.expiresAt - now),
  }));
}

function getTop10Leaderboard() {
  return Array.from(brawlRankings.values())
    .filter((entry) => entry.kills > 0)
    .sort((a, b) => b.kills - a.kills)
    .slice(0, 10)
    .map((entry) => ({ id: entry.id, name: entry.name, dept: entry.dept, kills: entry.kills }));
}

function getTopDepts() {
  return Array.from(deptScores.entries())
    .filter(([, kills]) => kills > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([dept, kills]) => ({ dept, kills }));
}

function getLeaderId() {
  const top = getTop10Leaderboard();
  return top.length > 0 ? top[0].id : "";
}

function pickWeightedCoinDef() {
  const totalWeight = COIN_TYPES.reduce((s, c) => s + c.weight, 0);
  let roll = Math.random() * totalWeight;
  for (const c of COIN_TYPES) {
    roll -= c.weight;
    if (roll <= 0) return c;
  }
  return COIN_TYPES[0];
}

function spawnOneCoin(nearSpot = null) {
  if (!nearSpot && coins.size >= MAX_ACTIVE_COINS) return null;
  const occupied = new Set(Array.from(coins.values()).map((c) => `${c.x},${c.y}`));
  let freeSpots = WALKABLE_SPOTS.filter(([x, y]) => !occupied.has(`${x},${y}`));
  if (freeSpots.length === 0) return null;
  if (nearSpot) {
    freeSpots.sort(
      (a, b) => Math.hypot(a[0] - nearSpot.x, a[1] - nearSpot.y) - Math.hypot(b[0] - nearSpot.x, b[1] - nearSpot.y)
    );
    freeSpots = freeSpots.slice(0, 4);
  }
  const [x, y] = freeSpots[Math.floor(Math.random() * freeSpots.length)];
  const def = pickWeightedCoinDef();
  const coin = {
    id: `c_${nextCoinId++}`,
    type: def.type,
    x,
    y,
    durationMs: def.durationMs,
  };
  coins.set(coin.id, coin);
  return coin;
}

// Periodically trigger a 30s Hot Zone coin storm at a famous HSTU landmark
setInterval(() => {
  const hasBrawlPeers = Array.from(peers.values()).some((p) => p.mode === "brawl");
  if (!hasBrawlPeers) return;
  const hz = HOT_ZONES[Math.floor(Math.random() * HOT_ZONES.length)];
  activeHotZone = { name: hz.name, x: hz.x, y: hz.y, expiresAt: Date.now() + 30000 };
  broadcast("hstu:brawl", { type: "hot_zone_started", name: hz.name, x: hz.x, y: hz.y, duration_ms: 30000 });
  for (let i = 0; i < 4; i++) {
    const bonusCoin = spawnOneCoin(hz);
    if (bonusCoin) broadcast("hstu:brawl", { type: "coin_spawned", coin: bonusCoin });
  }
  setTimeout(() => {
    if (activeHotZone && activeHotZone.name === hz.name) {
      activeHotZone = null;
      broadcast("hstu:brawl", { type: "hot_zone_ended" });
    }
  }, 30000);
}, 60000);

function ensureInitialCoins() {
  while (coins.size < MAX_ACTIVE_COINS) {
    if (!spawnOneCoin()) break;
  }
}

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

ensureInitialCoins();

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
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
  socket.setNoDelay(true);

  const accept = crypto.createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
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
    leaveVoiceRoom(peerId);
    endVoiceCall(peerId);
      broadcast(leaving.room_key, { type: "peer_left", id: peerId }, peerId);
      console.log(`[-] ${leaving.name} (${peerId}) left ${leaving.room_key}. Online: ${peers.size}`);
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
        for (let i = 0; i < payloadLen; i++) payload[i] = data[i] ^ mask[i % 4];
      } else {
        payload = rxBuffer.subarray(offset, offset + payloadLen);
      }

      rxBuffer = rxBuffer.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        cleanup();
        socket.end(encodeFrame(0x8, Buffer.alloc(0)));
        return;
      }
      if (opcode === 0x9) {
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

  function serializePeer(p, now = Date.now()) {
    pruneBuffs(p, now);
    return {
      id: p.id,
      name: p.name,
      dept: p.dept,
      tint: p.tint,
      weapon: p.weapon,
      x: p.x,
      y: p.y,
      facing: p.facing,
      anim: p.anim,
      hp: p.hp,
      max_hp: p.maxHp,
      kills: p.kills,
      deaths: p.deaths,
      dead: now < p.deadUntil,
      immune: countBuff(p, "immune") > 0 || now < p.protectedUntil,
    };
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const now = Date.now();

    if (msg.type === "join" && !peerId) {
      const clean = sanitizeName(msg.name);
      if (!clean) {
        sendJson({ type: "error", message: "Invalid English name (2-16 chars)." });
        return;
      }
      const uniqueName = ensureUniqueName(clean);
      peerId = `HSTU-${nextSerial++}`;
      const campusId = String(msg.campus_id || "hstu");
      const mode = msg.mode === "brawl" ? "brawl" : "roam";
      const roomKey = `${campusId}:${mode}`;
      const dept = VALID_DEPTS.has(String(msg.dept || "")) ? String(msg.dept) : "Guest";
      const tint = /^#[0-9a-fA-F]{6}$/.test(String(msg.tint || "")) ? String(msg.tint) : "#ffffff";
      const weapon = VALID_WEAPONS.has(String(msg.weapon || "")) ? String(msg.weapon) : "fist";

      let startX = Number(msg.x || 1184);
      let startY = Number(msg.y || 1872);
      if (mode === "brawl") {
        const sp = BRAWL_SPAWN_SPOTS[Math.floor(Math.random() * BRAWL_SPAWN_SPOTS.length)];
        startX = sp[0];
        startY = sp[1];
      }

      const snapshot = [];
      for (const p of peers.values()) {
        if (p.room_key === roomKey) snapshot.push(serializePeer(p, now));
      }

      const entry = {
        id: peerId,
        name: uniqueName,
        dept,
        tint,
        weapon,
        campus_id: campusId,
        mode,
        room_key: roomKey,
        x: startX,
        y: startY,
        facing: "down",
        anim: "idle_down",
        hp: BASE_HP,
        maxHp: BASE_HP,
        kills: 0,
        deaths: 0,
        killstreak: 0,
        buffs: [],
        lastChatMs: 0,
        lastAttackMs: 0,
        deadUntil: 0,
        protectedUntil: mode === "brawl" ? now + 2000 : 0,
        send: sendJson,
        close: () => socket.destroy(),
      };
      peers.set(peerId, entry);

      const welcomePayload = {
        type: "welcome",
        id: peerId,
        name: uniqueName,
        dept,
        tint,
        weapon,
        mode,
        x: startX,
        y: startY,
        hp: entry.hp,
        max_hp: entry.maxHp,
        peers: snapshot,
        voice_rooms: getVoiceRoomsSnapshot(),
      };
      if (mode === "brawl") {
        ensureInitialCoins();
        welcomePayload.coins = Array.from(coins.values());
        welcomePayload.leaderboard = getTop10Leaderboard();
        welcomePayload.top_depts = getTopDepts();
        welcomePayload.leader_id = getLeaderId();
        if (activeHotZone && activeHotZone.expiresAt > now) {
          welcomePayload.hot_zone = { name: activeHotZone.name, x: activeHotZone.x, y: activeHotZone.y, duration_ms: activeHotZone.expiresAt - now };
        }
      }

      sendJson(welcomePayload);
      broadcast(roomKey, { type: "peer_joined", ...serializePeer(entry, now) }, peerId);
      console.log(`[+] ${uniqueName} (${peerId}) joined ${roomKey}. Online: ${peers.size}`);
      return;
    }

    if (!peerId || !peers.has(peerId)) return;
    const sender = peers.get(peerId);

    if (msg.type === "ping") {
      sendJson({ type: "pong" });
      return;
    }

    if (msg.type === "move") {
      if (sender.mode === "brawl" && now < sender.deadUntil) return;
      const nx = Math.max(0, Math.min(1920, Number(msg.x ?? sender.x)));
      const ny = Math.max(0, Math.min(2560, Number(msg.y ?? sender.y)));
      // Prevent gross teleport cheats in Brawl mode (allow up to 420px jitter/lag cushion)
      if (sender.mode === "brawl" && Math.hypot(nx - sender.x, ny - sender.y) > 420) {
        return;
      }
      sender.x = nx;
      sender.y = ny;
      sender.facing = String(msg.facing || sender.facing).slice(0, 12);
      sender.anim = String(msg.anim || sender.anim).slice(0, 20);
      pruneBuffs(sender, now);
      broadcast(
        sender.room_key,
        {
          type: "state",
          id: peerId,
          x: sender.x,
          y: sender.y,
          facing: sender.facing,
          anim: sender.anim,
          hp: sender.hp,
          max_hp: sender.maxHp,
          immune: countBuff(sender, "immune") > 0 || now < sender.protectedUntil,
        },
        peerId
      );
      return;
    }

    if (msg.type === "chat") {
      if (now - sender.lastChatMs < CHAT_COOLDOWN_MS) return;
      if (!isValidEnglishChat(msg.text)) {
        sendJson({ type: "error", message: "Chat allows English text only (max 100 chars)." });
        return;
      }
      sender.lastChatMs = now;
      const text = censorChat(String(msg.text).trim().slice(0, MAX_CHAT_LEN));
      broadcast(sender.room_key, { type: "chat", id: peerId, name: sender.name, text }, null);
      return;
    }

    if (msg.type === "pm_request") {
      prunePmRequests(now);
      const targetId = String(msg.target_id || "");
      const target = peers.get(targetId);
      if (!target || target.id === peerId || target.room_key !== sender.room_key) {
        sendJson({ type: "error", message: "Player is no longer available." });
        return;
      }
      if (pmPairs.has(pairKey(peerId, targetId))) {
        sendJson({ type: "pm_accepted", peer_id: target.id, peer_name: target.name, peer_dept: target.dept });
        return;
      }
      // Limit: 1 active pending request from sender to target
      for (const req of pmRequests.values()) {
        if (req.fromId === peerId && req.toId === targetId) {
          sendJson({ type: "error", message: "Chat request already pending." });
          return;
        }
      }
      // Limit: up to 20 pending requests in target's inbox
      let targetCount = 0;
      for (const req of pmRequests.values()) {
        if (req.toId === targetId) targetCount++;
      }
      if (targetCount >= MAX_PM_INBOX) {
        sendJson({ type: "error", message: `${target.name}'s request inbox is full (20 max).` });
        return;
      }
      let note = String(msg.note || "").trim().slice(0, MAX_PM_NOTE_LEN);
      if (note.length > 0 && !isValidEnglishChat(note)) {
        sendJson({ type: "error", message: "Request note must be English text (max 20 chars)." });
        return;
      }
      note = note.length > 0 ? censorChat(note) : "Wants to chat!";
      const reqId = `pmr_${nextPmReqId++}`;
      const expiresAt = now + PM_REQ_TTL_MS;
      pmRequests.set(reqId, {
        id: reqId,
        fromId: peerId,
        fromName: sender.name,
        fromDept: sender.dept,
        toId: targetId,
        note,
        expiresAt,
        roomKey: sender.room_key,
      });
      target.send({
        type: "pm_request_received",
        request_id: reqId,
        from_id: peerId,
        from_name: sender.name,
        from_dept: sender.dept,
        note,
        ttl_ms: PM_REQ_TTL_MS,
      });
      sendJson({ type: "pm_request_sent", request_id: reqId, target_id: targetId, target_name: target.name });
      return;
    }

    if (msg.type === "pm_respond") {
      prunePmRequests(now);
      const reqId = String(msg.request_id || "");
      const req = pmRequests.get(reqId);
      if (!req || req.toId !== peerId) {
        sendJson({ type: "error", message: "Chat request expired or not found." });
        return;
      }
      pmRequests.delete(reqId);
      const requester = peers.get(req.fromId);
      if (Boolean(msg.accept)) {
        pmPairs.add(pairKey(req.fromId, req.toId));
        sendJson({ type: "pm_accepted", peer_id: req.fromId, peer_name: req.fromName, peer_dept: req.fromDept });
        if (requester) {
          requester.send({ type: "pm_accepted", peer_id: sender.id, peer_name: sender.name, peer_dept: sender.dept });
        }
      } else if (requester) {
        requester.send({ type: "pm_declined", target_id: sender.id, target_name: sender.name });
      }
      return;
    }

    if (msg.type === "pm_chat") {
      if (now - sender.lastChatMs < CHAT_COOLDOWN_MS) return;
      const targetId = String(msg.target_id || "");
      const target = peers.get(targetId);
      if (!target || target.room_key !== sender.room_key) {
        sendJson({ type: "error", message: "Player is offline." });
        return;
      }
      if (!pmPairs.has(pairKey(peerId, targetId))) {
        sendJson({ type: "error", message: "Send a chat request first." });
        return;
      }
      if (!isValidEnglishChat(msg.text)) {
        sendJson({ type: "error", message: "PM allows English text only (max 100 chars)." });
        return;
      }
      sender.lastChatMs = now;
      const text = censorChat(String(msg.text).trim().slice(0, MAX_CHAT_LEN));
      const payload = {
        type: "pm_message",
        from_id: sender.id,
        from_name: sender.name,
        to_id: target.id,
        to_name: target.name,
        text,
      };
      sendJson(payload);
      target.send(payload);
      return;
    }

    // --- Voice Chat (Open Rooms max 20 + 1-to-1 Calls + WebRTC Signaling) ---
    if (msg.type === "voice_join_room") {
      const roomId = String(msg.room_id || "");
      const room = VOICE_ROOMS.get(roomId);
      if (!room) {
        sendJson({ type: "error", message: "Voice room not found." });
        return;
      }
      if (room.members.size >= MAX_VOICE_ROOM_MEMBERS && !room.members.has(peerId)) {
        sendJson({ type: "error", message: `${room.name} is full (20/20).` });
        return;
      }
      endVoiceCall(peerId);
      leaveVoiceRoom(peerId);
      const existing = Array.from(room.members);
      room.members.add(peerId);
      sendJson({ type: "voice_room_joined", room_id: roomId, room_name: room.name, peers: existing });
      for (const mid of existing) {
        const mp = peers.get(mid);
        if (mp) mp.send({ type: "voice_peer_joined", room_id: roomId, peer_id: peerId, name: sender.name });
      }
      broadcastVoiceRooms();
      return;
    }

    if (msg.type === "voice_leave_room") {
      leaveVoiceRoom(peerId);
      sendJson({ type: "voice_room_left" });
      return;
    }

    if (msg.type === "voice_call_req") {
      const targetId = String(msg.target_id || "");
      const target = peers.get(targetId);
      if (!target || target.id === peerId) {
        sendJson({ type: "error", message: "Player is offline." });
        return;
      }
      if (activeVoiceCalls.has(targetId)) {
        sendJson({ type: "error", message: `${target.name} is already in a call.` });
        return;
      }
      target.send({
        type: "voice_call_incoming",
        from_id: peerId,
        from_name: sender.name,
        from_dept: sender.dept,
      });
      sendJson({ type: "voice_call_ringing", target_id: targetId, target_name: target.name });
      return;
    }

    if (msg.type === "voice_call_resp") {
      const fromId = String(msg.from_id || "");
      const requester = peers.get(fromId);
      if (!requester) {
        sendJson({ type: "error", message: "Caller went offline." });
        return;
      }
      if (Boolean(msg.accept)) {
        leaveVoiceRoom(peerId);
        leaveVoiceRoom(fromId);
        endVoiceCall(peerId);
        endVoiceCall(fromId);
        activeVoiceCalls.set(peerId, fromId);
        activeVoiceCalls.set(fromId, peerId);
        sendJson({ type: "voice_call_started", peer_id: fromId, peer_name: requester.name, initiator: false });
        requester.send({ type: "voice_call_started", peer_id: peerId, peer_name: sender.name, initiator: true });
      } else {
        requester.send({ type: "voice_call_declined", target_id: peerId, target_name: sender.name });
      }
      return;
    }

    if (msg.type === "voice_call_end") {
      endVoiceCall(peerId);
      sendJson({ type: "voice_call_ended", peer_id: peerId });
      return;
    }

    if (msg.type === "rtc_signal") {
      const targetId = String(msg.target_id || "");
      const target = peers.get(targetId);
      if (!target) return;
      target.send({
        type: "rtc_signal",
        from_id: peerId,
        signal: msg.signal || {},
      });
      return;
    }

    // --- HSTU Brawl Only Events ---
    if (sender.mode !== "brawl") return;

    if (msg.type === "pickup_coin") {
      if (now < sender.deadUntil) return;
      const coinId = String(msg.coin_id || "");
      const coin = coins.get(coinId);
      if (!coin) return;

      if (msg.x !== undefined && msg.y !== undefined) {
        const px = Math.max(0, Math.min(1920, Number(msg.x)));
        const py = Math.max(0, Math.min(2560, Number(msg.y)));
        if (Math.hypot(px - sender.x, py - sender.y) <= 140) {
          sender.x = px;
          sender.y = py;
        }
      }

      const dist = Math.hypot(sender.x - coin.x, sender.y - coin.y);
      if (dist > 64) return;

      coins.delete(coinId);
      pruneBuffs(sender, now);
      sender.buffs.push({ type: coin.type, expiresAt: now + coin.durationMs });

      const newMax = getMaxHp(sender);
      sender.maxHp = newMax;
      if (coin.type === "heal") {
        sender.hp = Math.min(newMax, sender.hp + 40);
      }

      broadcast(sender.room_key, { type: "coin_removed", coin_id: coinId }, null);
      broadcast(
        sender.room_key,
        {
          type: "buff_applied",
          id: peerId,
          buff_type: coin.type,
          duration_ms: coin.durationMs,
          hp: sender.hp,
          max_hp: sender.maxHp,
          immune: countBuff(sender, "immune") > 0 || now < sender.protectedUntil,
          buffs: serializeBuffs(sender, now),
        },
        null
      );

      // Respawn a replacement coin elsewhere after 2.5 seconds
      setTimeout(() => {
        const fresh = spawnOneCoin();
        if (fresh) {
          broadcast(`${sender.campus_id}:brawl`, { type: "coin_spawned", coin: fresh }, null);
        }
      }, 2500);
      return;
    }

    if (msg.type === "attack") {
      if (now < sender.deadUntil) return;
      pruneBuffs(sender, now);

      const rapidStacks = countBuff(sender, "rapid");
      const cooldownMs = Math.max(160, Math.round(BASE_COOLDOWN_MS / (1 + 0.55 * rapidStacks)));
      if (now - sender.lastAttackMs < cooldownMs) return;
      sender.lastAttackMs = now;

      if (msg.x !== undefined) sender.x = Number(msg.x);
      if (msg.y !== undefined) sender.y = Number(msg.y);
      if (msg.facing) sender.facing = String(msg.facing).slice(0, 12);

      const reachPx = BASE_REACH + countBuff(sender, "reach") * 18;
      const damage = BASE_DAMAGE + countBuff(sender, "damage") * 12;
      const lifestealRatio = Math.min(1.2, countBuff(sender, "lifesteal") * 0.4);

      broadcast(
        sender.room_key,
        { type: "swing", id: peerId, x: sender.x, y: sender.y, facing: sender.facing, reach: reachPx, weapon: sender.weapon },
        null
      );

      // Facing unit vector for directional melee cone
      let fx = 0, fy = 1;
      if (sender.facing === "up") { fx = 0; fy = -1; }
      else if (sender.facing === "down") { fx = 0; fy = 1; }
      else if (sender.facing === "left") { fx = -1; fy = 0; }
      else if (sender.facing === "right") { fx = 1; fy = 0; }

      // Check close-range enemies in front of the attacker (+4px latency cushion)
      for (const target of peers.values()) {
        if (target.id === peerId || target.room_key !== sender.room_key) continue;
        if (now < target.deadUntil) continue;
        pruneBuffs(target, now);

        const dx = target.x - sender.x;
        const dy = target.y - sender.y;
        const dist = Math.hypot(dx, dy);
        if (dist > reachPx + 4) continue;
        if (dist > 10) {
          const dot = (dx * fx + dy * fy) / dist;
          if (dot < 0.35) continue;
        }

        if (countBuff(target, "immune") > 0 || now < target.protectedUntil) {
          broadcast(
            sender.room_key,
            { type: "attack_blocked", target_id: target.id, attacker_id: peerId },
            null
          );
          continue;
        }

        target.hp = Math.max(0, target.hp - damage);
        if (lifestealRatio > 0) {
          const healAmt = Math.max(1, Math.round(damage * lifestealRatio));
          sender.hp = Math.min(sender.maxHp, sender.hp + healAmt);
        }

        const dirX = dist > 0.1 ? (target.x - sender.x) / dist : 0;
        const dirY = dist > 0.1 ? (target.y - sender.y) / dist : 1;

        broadcast(
          sender.room_key,
          {
            type: "player_hit",
            attacker_id: peerId,
            target_id: target.id,
            damage,
            target_hp: target.hp,
            target_max_hp: target.maxHp,
            attacker_hp: sender.hp,
            attacker_max_hp: sender.maxHp,
            knock_x: Math.round(dirX * 14),
            knock_y: Math.round(dirY * 14),
          },
          null
        );

        if (target.hp <= 0) {
          const wasKing = target.id === getLeaderId() && target.kills > 0;
          const killGain = wasKing ? 2 : 1;
          sender.kills += killGain;
          sender.killstreak += 1;
          target.deaths += 1;
          target.killstreak = 0;
          target.deadUntil = now + 2500;
          target.buffs = [];
          target.maxHp = BASE_HP;

          brawlRankings.set(sender.id, { id: sender.id, name: sender.name, dept: sender.dept, kills: sender.kills });
          deptScores.set(sender.dept, (deptScores.get(sender.dept) || 0) + killGain);
          const top10 = getTop10Leaderboard();

          broadcast(
            sender.room_key,
            {
              type: "player_killed",
              killer_id: sender.id,
              killer_name: sender.name,
              killer_dept: sender.dept,
              killer_kills: sender.kills,
              killer_streak: sender.killstreak,
              kingslayer: wasKing,
              victim_id: target.id,
              victim_name: target.name,
              victim_deaths: target.deaths,
              leaderboard: top10,
              top_depts: getTopDepts(),
              leader_id: getLeaderId(),
            },
            null
          );

          const victimRef = target;
          setTimeout(() => {
            if (!peers.has(victimRef.id)) return;
            const sp = BRAWL_SPAWN_SPOTS[Math.floor(Math.random() * BRAWL_SPAWN_SPOTS.length)];
            victimRef.x = sp[0];
            victimRef.y = sp[1];
            victimRef.hp = BASE_HP;
            victimRef.maxHp = BASE_HP;
            victimRef.deadUntil = 0;
            victimRef.protectedUntil = Date.now() + 2000;
            broadcast(
              victimRef.room_key,
              {
                type: "player_respawn",
                id: victimRef.id,
                x: victimRef.x,
                y: victimRef.y,
                hp: victimRef.hp,
                max_hp: victimRef.maxHp,
              },
              null
            );
          }, 2500);
        }
      }
    }
  }
});

server.listen(PORT, () => {
  console.log(`Nexus Campus WebSocket server listening on ws://0.0.0.0:${PORT}`);
});
