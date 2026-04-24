const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, "public");
const TICK_RATE = 30;
const MAX_PLAYERS = 4;
const WIDTH = 1280;
const HEIGHT = 720;
const PLAYER_COLORS = ["#f45d48", "#36a3ff", "#ffd23f", "#64d66a"];
const ROUND_OPTIONS = [6, 9, 16];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

const clients = new Map();
let hostId = null;
let nextMapIndex = 0;
let nextRoundCount = 6;
let game = createGame();
let roundTimer = null;

const server = http.createServer((req, res) => {
  const safeUrl = decodeURIComponent(req.url.split("?")[0]);
  const filePath = safeUrl === "/" ? "/index.html" : safeUrl;
  const target = path.normalize(path.join(PUBLIC_DIR, filePath));

  if (!target.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(target, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(target)] || "application/octet-stream" });
    res.end(data);
  });
});

server.on("upgrade", (req, socket) => {
  if (req.headers.upgrade?.toLowerCase() !== "websocket") {
    socket.destroy();
    return;
  }

  const key = req.headers["sec-websocket-key"];
  const accept = crypto
    .createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");

  socket.write([
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "\r\n"
  ].join("\r\n"));

  addClient(socket);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Tank game listening on http://localhost:${PORT}`);
});

setInterval(tick, 1000 / TICK_RATE);

function addClient(socket) {
  const id = crypto.randomUUID();
  const playerIndex = clients.size;
  const client = {
    id,
    socket,
    name: `玩家${playerIndex + 1}`,
    ready: false,
    input: { thrust: 0, turn: 0, aim: 0, shooting: false },
    alive: game.status === "lobby",
    score: 0,
    color: PLAYER_COLORS[playerIndex % PLAYER_COLORS.length],
    buffer: Buffer.alloc(0)
  };

  if (clients.size >= MAX_PLAYERS) {
    sendFrame(socket, JSON.stringify({ type: "error", message: "房间已满，最多支持4名玩家。" }));
    socket.end();
    return;
  }

  clients.set(id, client);
  if (!hostId) hostId = id;
  resetPlayer(client, spawnForIndex(playerIndex, MAPS[game.mapIndex]));

  send(client, { type: "welcome", id, width: WIDTH, height: HEIGHT });
  broadcastLobby();

  socket.on("data", (chunk) => handleData(client, chunk));
  socket.on("close", () => removeClient(id));
  socket.on("error", () => removeClient(id));
}

function removeClient(id) {
  clients.delete(id);
  if (hostId === id) hostId = clients.keys().next().value || null;
  if (clients.size === 0) {
    clearRoundTimer();
    game = createGame();
  }
  broadcastLobby();
}

function handleData(client, chunk) {
  client.buffer = Buffer.concat([client.buffer, chunk]);
  while (client.buffer.length >= 2) {
    const frame = parseFrame(client.buffer);
    if (!frame) return;
    client.buffer = client.buffer.subarray(frame.length);
    if (frame.opcode === 8) {
      client.socket.end();
      return;
    }
    if (frame.opcode !== 1) continue;
    try {
      handleMessage(client, JSON.parse(frame.payload.toString("utf8")));
    } catch {
      send(client, { type: "error", message: "消息格式错误。" });
    }
  }
}

function parseFrame(buffer) {
  const b0 = buffer[0];
  const b1 = buffer[1];
  let offset = 2;
  let length = b1 & 0x7f;
  const masked = (b1 & 0x80) !== 0;

  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    length = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }

  if (!masked || buffer.length < offset + 4 + length) return null;

  const mask = buffer.subarray(offset, offset + 4);
  offset += 4;
  const payload = Buffer.alloc(length);
  for (let i = 0; i < length; i += 1) payload[i] = buffer[offset + i] ^ mask[i % 4];

  return { opcode: b0 & 0x0f, payload, length: offset + length };
}

function handleMessage(client, msg) {
  if (msg.type === "name") {
    client.name = String(msg.name || client.name).slice(0, 14);
    broadcastLobby();
  }
  if (msg.type === "ready") {
    client.ready = Boolean(msg.ready);
    broadcastLobby();
  }
  if (msg.type === "map" && client.id === hostId && game.status === "lobby") {
    nextMapIndex = clamp(Math.floor(Number(msg.mapIndex) || 0), 0, MAPS.length - 1);
    broadcastLobby();
  }
  if (msg.type === "rounds" && client.id === hostId && game.status === "lobby") {
    const rounds = Math.floor(Number(msg.rounds) || nextRoundCount);
    if (ROUND_OPTIONS.includes(rounds)) nextRoundCount = rounds;
    broadcastLobby();
  }
  if (msg.type === "start" && client.id === hostId && canStart()) {
    startMatch();
  }
  if (msg.type === "input") {
    client.input = {
      thrust: clamp(Number(msg.thrust) || 0, -1, 1),
      turn: clamp(Number(msg.turn) || 0, -1, 1),
      aim: Number(msg.aim) || 0,
      shooting: Boolean(msg.shooting)
    };
  }
}

function canStart() {
  return clients.size > 0 && Array.from(clients.values()).every((client) => client.ready);
}

function startMatch() {
  for (const client of clients.values()) client.score = 0;
  startRound(nextMapIndex, 1, nextRoundCount);
}

function startRound(mapIndex, roundNumber = game.roundNumber, totalRounds = game.totalRounds) {
  clearRoundTimer();
  game = createGame(mapIndex, "playing", roundNumber, totalRounds);
  const occupied = [];
  Array.from(clients.values()).forEach((client, index) => {
    client.alive = true;
    client.ready = false;
    const spawn = spawnForIndex(index, MAPS[mapIndex], occupied);
    occupied.push(spawn);
    resetPlayer(client, spawn);
  });
  broadcast({ type: "roundStart", mapIndex, roundNumber, totalRounds });
  broadcastLobby();
}

function tick() {
  const dt = 1 / TICK_RATE;
  const hadExplosions = game.explosions.length > 0;

  game.explosions.forEach((explosion) => {
    explosion.ttl = Math.max(0, explosion.ttl - dt);
  });
  game.explosions = game.explosions.filter((explosion) => explosion.ttl > 0);

  if (game.status !== "playing") {
    if (hadExplosions) broadcastState();
    return;
  }

  const map = MAPS[game.mapIndex];

  for (const client of clients.values()) {
    if (!client.alive) continue;
    const p = client.player;
    p.angle += client.input.turn * 3.4 * dt;
    p.vx += Math.cos(p.angle) * client.input.thrust * 480 * dt;
    p.vy += Math.sin(p.angle) * client.input.thrust * 480 * dt;
    p.vx *= 0.88;
    p.vy *= 0.88;
    moveEntity(p, p.vx * dt, p.vy * dt, 22, map);
    p.turret = client.input.aim || p.angle;
    p.cooldown = Math.max(0, p.cooldown - dt);
    if (client.input.shooting && p.cooldown <= 0) fireBullet(client, p);
  }

  for (const bullet of game.bullets) {
    bullet.ttl -= dt;
    bullet.age += dt;
    const prevX = bullet.x;
    const prevY = bullet.y;
    bullet.x += bullet.vx * dt;
    bullet.y += bullet.vy * dt;

    if (bullet.x < 0 || bullet.x > WIDTH) bullet.vx *= -1;
    if (bullet.y < 0 || bullet.y > HEIGHT) bullet.vy *= -1;
    if (hitsWall(bullet.x, bullet.y, 7, map)) {
      bullet.x = prevX;
      bullet.y = prevY;
      if (!hitsWall(prevX + bullet.vx * dt, prevY, 7, map)) bullet.vy *= -1;
      else bullet.vx *= -1;
      bullet.bounces += 1;
    }

    for (const target of clients.values()) {
      if (!target.alive) continue;
      if (target.id === bullet.ownerId && bullet.age < 0.18) continue;
      if (distance(target.player.x, target.player.y, bullet.x, bullet.y) < 28) {
        target.alive = false;
        const owner = clients.get(bullet.ownerId);
        if (owner && owner.id !== target.id) owner.score += 1;
        addExplosion(target.player.x, target.player.y, target.color);
        bullet.ttl = 0;
      }
    }
  }

  game.bullets = game.bullets.filter((bullet) => bullet.ttl > 0 && bullet.bounces < 5);

  const alive = Array.from(clients.values()).filter((client) => client.alive);
  if (alive.length <= 1 && clients.size > 1) {
    finishRound();
  }

  broadcastState();
}

function finishRound() {
  if (game.status !== "playing") return;
  game.status = game.roundNumber >= game.totalRounds ? "lobby" : "between";
  game.bullets = [];
  broadcastState();
  broadcastLobby();

  if (game.status === "between") {
    roundTimer = setTimeout(() => {
      const nextRound = game.roundNumber + 1;
      const nextMap = (game.mapIndex + 1) % MAPS.length;
      nextMapIndex = nextMap;
      startRound(nextMap, nextRound, game.totalRounds);
    }, 1000);
  }
}

function addExplosion(x, y, color) {
  game.explosions.push({
    id: crypto.randomUUID(),
    x,
    y,
    color,
    ttl: 0.5,
    maxTtl: 0.5
  });
}

function moveEntity(entity, dx, dy, radius, map) {
  const nextX = clamp(entity.x + dx, radius, WIDTH - radius);
  if (!hitsWall(nextX, entity.y, radius, map)) entity.x = nextX;
  else entity.vx *= -0.2;

  const nextY = clamp(entity.y + dy, radius, HEIGHT - radius);
  if (!hitsWall(entity.x, nextY, radius, map)) entity.y = nextY;
  else entity.vy *= -0.2;
}

function hitsWall(x, y, radius, map) {
  return map.walls.some((wall) => (
    x + radius > wall.x &&
    x - radius < wall.x + wall.w &&
    y + radius > wall.y &&
    y - radius < wall.y + wall.h
  ));
}

function fireBullet(client, p) {
  p.cooldown = 0.55;
  const speed = 650;
  game.bullets.push({
    id: crypto.randomUUID(),
    ownerId: client.id,
    x: p.x + Math.cos(p.turret) * 32,
    y: p.y + Math.sin(p.turret) * 32,
    vx: Math.cos(p.turret) * speed,
    vy: Math.sin(p.turret) * speed,
    ttl: 4,
    age: 0,
    bounces: 0,
    color: client.color
  });
}

function broadcastLobby() {
  broadcast({
    type: "lobby",
    hostId,
    canStart: canStart(),
    selectedMap: nextMapIndex,
    selectedRounds: nextRoundCount,
    roundOptions: ROUND_OPTIONS,
    status: game.status,
    roundNumber: game.roundNumber,
    totalRounds: game.totalRounds,
    maps: MAPS.map((map, index) => ({ index, name: map.name })),
    players: Array.from(clients.values()).map(playerInfo)
  });
}

function broadcastState() {
  broadcast({
    type: "state",
    status: game.status,
    mapIndex: game.mapIndex,
    roundNumber: game.roundNumber,
    totalRounds: game.totalRounds,
    map: MAPS[game.mapIndex],
    bullets: game.bullets,
    explosions: game.explosions,
    players: Array.from(clients.values()).map((client) => ({
      ...playerInfo(client),
      alive: client.alive,
      tank: client.player
    }))
  });
}

function playerInfo(client) {
  return {
    id: client.id,
    name: client.name,
    ready: client.ready,
    isHost: client.id === hostId,
    color: client.color,
    score: client.score
  };
}

function send(client, message) {
  sendFrame(client.socket, JSON.stringify(message));
}

function broadcast(message) {
  const payload = JSON.stringify(message);
  for (const client of clients.values()) sendFrame(client.socket, payload);
}

function sendFrame(socket, data) {
  const payload = Buffer.from(data);
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x81, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

function resetPlayer(client, spawn) {
  client.player = { x: spawn.x, y: spawn.y, vx: 0, vy: 0, angle: spawn.angle, turret: spawn.angle, cooldown: 0 };
}

function spawnForIndex(index, map, occupied = []) {
  const preferred = [
    { x: 120, y: 110, angle: 0.35 },
    { x: WIDTH - 120, y: HEIGHT - 110, angle: Math.PI + 0.35 },
    { x: WIDTH - 120, y: 110, angle: Math.PI - 0.35 },
    { x: 120, y: HEIGHT - 110, angle: -0.35 }
  ];
  const candidates = [
    preferred[index % preferred.length],
    ...preferred,
    ...openCellCenters(map, index)
  ];

  return candidates.find((spawn) => isSafeSpawn(spawn, map, occupied)) || preferred[index % preferred.length];
}

function openCellCenters(map, offset = 0) {
  const cols = 16;
  const rows = 9;
  const cellW = WIDTH / cols;
  const cellH = HEIGHT / rows;
  const centers = [];

  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      centers.push({
        x: Math.round(x * cellW + cellW / 2),
        y: Math.round(y * cellH + cellH / 2),
        angle: Math.atan2(HEIGHT / 2 - (y * cellH + cellH / 2), WIDTH / 2 - (x * cellW + cellW / 2))
      });
    }
  }

  centers.sort((a, b) => spawnPreference(a, offset) - spawnPreference(b, offset));
  return centers;
}

function spawnPreference(spawn, index) {
  const targets = [
    { x: 110, y: 100 },
    { x: WIDTH - 110, y: HEIGHT - 100 },
    { x: WIDTH - 110, y: 100 },
    { x: 110, y: HEIGHT - 100 }
  ];
  const target = targets[index % targets.length];
  return distance(spawn.x, spawn.y, target.x, target.y);
}

function isSafeSpawn(spawn, map, occupied) {
  return !hitsWall(spawn.x, spawn.y, 34, map) &&
    occupied.every((other) => distance(spawn.x, spawn.y, other.x, other.y) >= 150);
}

function clearRoundTimer() {
  if (roundTimer) clearTimeout(roundTimer);
  roundTimer = null;
}

function createGame(mapIndex = nextMapIndex, status = "lobby", roundNumber = 0, totalRounds = nextRoundCount) {
  return {
    status,
    mapIndex,
    roundNumber,
    totalRounds,
    bullets: [],
    explosions: []
  };
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function distance(x1, y1, x2, y2) {
  return Math.hypot(x1 - x2, y1 - y2);
}

const MAPS = [
  mazeMap("回廊迷城", ["..#...#....#....", "..#.#.#.##.#.##.", "....#......#....", ".####.####.####.", "......#..#......", ".####.####.####.", "....#......#....", ".##.#.##.#.#.#..", "....#....#...#.."]),
  mazeMap("折线巷战", ["...#....#....#..", "##.#.##.#.##.#..", "......#...#.....", ".####.#.#.#.###.", "......#.#.#.....", ".###.#.#.#.####.", ".....#...#......", "..#.##.#.##.#.##", "..#....#....#..."]),
  mazeMap("蜂巢通道", ["..#..#....#..#..", ".#..#..##..#..#.", "....#......#....", "###...####...###", "....#..##..#....", "###...####...###", "....#......#....", ".#..#..##..#..#.", "..#..#....#..#.."]),
  mazeMap("双螺旋", ["....#......#....", ".##.#.####.#.##.", "....#.#..#.#....", "####..#..#..####", "......#..#......", "####..#..#..####", "....#.#..#.#....", ".##.#.####.#.##.", "....#......#...."]),
  mazeMap("暗门棋盘", ["..#...##...#....", "..#.#....#.#.##.", "....#.##.#......", ".##...##...##.#.", "....#....#......", ".#.##....##...#.", "......##.#....#.", ".##.#....#.#.#..", "....#...##...#.."]),
  mazeMap("窄巷围城", ["................", ".####.####.####.", ".#....#..#....#.", ".#.##.#..#.##.#.", "...##......##...", ".#.##.#..#.##.#.", ".#....#..#....#.", ".####.####.####.", "................"]),
  mazeMap("镜面迷宫", ["...#..#..#..#...", ".#.#..#..#..#.#.", ".#....#..#....#.", ".###.##..##.###.", "......#..#......", ".###.##..##.###.", ".#....#..#....#.", ".#.#..#..#..#.#.", "...#..#..#..#..."]),
  mazeMap("碎墙长廊", ["..##....##....#.", "....##....##....", ".##....##....##.", "....##....##....", "..#....##....#..", "....##....##....", ".##....##....##.", "....##....##....", ".#....##....##.."]),
  mazeMap("十字迷阵", ["....#......#....", ".##.#.####.#.##.", "....#......#....", "####.##..##.####", "......#..#......", "####.##..##.####", "....#......#....", ".##.#.####.#.##.", "....#......#...."]),
  mazeMap("终局迷宫", ["..#....##....#..", "..#.##....##.#..", "....#..##..#....", ".##...#..#...##.", "....##....##....", ".##...#..#...##.", "....#..##..#....", "..#.##....##.#..", "..#....##....#.."])
];

function mazeMap(name, rows) {
  const cellW = WIDTH / 16;
  const cellH = HEIGHT / 9;
  const padX = 7;
  const padY = 7;
  const walls = [];

  rows.forEach((row, y) => {
    [...row].forEach((cell, x) => {
      if (cell !== "#") return;
      walls.push({
        x: Math.round(x * cellW + padX),
        y: Math.round(y * cellH + padY),
        w: Math.round(cellW - padX * 2),
        h: Math.round(cellH - padY * 2)
      });
    });
  });

  return { name, walls };
}
