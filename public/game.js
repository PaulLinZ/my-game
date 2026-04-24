const canvas = document.getElementById("game");
const ctx = canvas.getContext("2d");
const connection = document.getElementById("connection");
const playersEl = document.getElementById("players");
const readyBtn = document.getElementById("readyBtn");
const startBtn = document.getElementById("startBtn");
const mapSelect = document.getElementById("mapSelect");
const roundSelect = document.getElementById("roundSelect");
const hostBadge = document.getElementById("hostBadge");
const nameInput = document.getElementById("nameInput");
const saveName = document.getElementById("saveName");
const stick = document.getElementById("stick");
const knob = document.getElementById("knob");
const fireButton = document.getElementById("fireButton");

let socket;
let myId = null;
let lobby = null;
let state = null;
let ready = false;
let keys = new Set();
let pointerAim = 0;
let shooting = false;
let touchVector = { x: 0, y: 0 };
let lastInput = "";

connect();
requestAnimationFrame(draw);
setInterval(sendInput, 1000 / 30);

readyBtn.addEventListener("click", () => {
  ready = !ready;
  send({ type: "ready", ready });
});

startBtn.addEventListener("click", () => send({ type: "start" }));

mapSelect.addEventListener("change", () => {
  send({ type: "map", mapIndex: Number(mapSelect.value) });
});

roundSelect.addEventListener("change", () => {
  send({ type: "rounds", rounds: Number(roundSelect.value) });
});

saveName.addEventListener("click", () => {
  const name = nameInput.value.trim();
  if (name) send({ type: "name", name });
});

window.addEventListener("keydown", (event) => keys.add(event.key.toLowerCase()));
window.addEventListener("keyup", (event) => keys.delete(event.key.toLowerCase()));

canvas.addEventListener("pointermove", (event) => {
  const tank = getMyTank();
  if (!tank) return;
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  pointerAim = Math.atan2((event.clientY - rect.top) * scaleY - tank.y, (event.clientX - rect.left) * scaleX - tank.x);
});

canvas.addEventListener("pointerdown", (event) => {
  if (event.pointerType === "mouse" && event.button === 0) shooting = true;
});

window.addEventListener("pointerup", (event) => {
  if (event.pointerType === "mouse") shooting = false;
});

stick.addEventListener("pointerdown", handleStick);
stick.addEventListener("pointermove", handleStick);
stick.addEventListener("pointerup", resetStick);
stick.addEventListener("pointercancel", resetStick);
fireButton.addEventListener("pointerdown", () => {
  shooting = true;
});
fireButton.addEventListener("pointerup", () => {
  shooting = false;
});
fireButton.addEventListener("pointercancel", () => {
  shooting = false;
});

function connect() {
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  socket = new WebSocket(`${protocol}://${location.host}`);
  socket.addEventListener("open", () => {
    connection.textContent = "已连接";
  });
  socket.addEventListener("close", () => {
    connection.textContent = "连接断开，正在重连...";
    setTimeout(connect, 1200);
  });
  socket.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.type === "welcome") myId = msg.id;
    if (msg.type === "lobby") {
      lobby = msg;
      renderLobby();
    }
    if (msg.type === "state") state = msg;
    if (msg.type === "roundStart") ready = false;
  });
}

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function sendInput() {
  const keyboardThrust = (keys.has("w") ? 1 : 0) + (keys.has("s") ? -1 : 0);
  const keyboardTurn = (keys.has("d") ? 1 : 0) + (keys.has("a") ? -1 : 0);
  const usingTouch = Math.hypot(touchVector.x, touchVector.y) > 0.08;
  const thrust = usingTouch ? -touchVector.y : keyboardThrust;
  const turn = usingTouch ? touchVector.x : keyboardTurn;
  const tank = getMyTank();
  const aim = usingTouch && tank ? tank.angle + touchVector.x * 0.75 : pointerAim || tank?.angle || 0;
  const input = { type: "input", thrust, turn, aim, shooting };
  const packed = JSON.stringify(input);
  if (packed !== lastInput) {
    send(input);
    lastInput = packed;
  }
}

function renderLobby() {
  playersEl.innerHTML = "";
  lobby.players.forEach((player) => {
    const row = document.createElement("div");
    row.className = "player";
    row.innerHTML = `
      <span class="dot" style="background:${player.color}"></span>
      <strong>${escapeHtml(player.name)}${player.isHost ? " · 房主" : ""}</strong>
      <span class="status">${player.ready ? "已准备" : "未准备"} · ${player.score}分</span>
    `;
    playersEl.appendChild(row);
  });

  hostBadge.textContent = lobby.roundNumber > 0 ? `${lobby.roundNumber}/${lobby.totalRounds}局` : (myId && lobby.hostId === myId ? "你是房主" : "等待房主");
  readyBtn.textContent = ready ? "取消准备" : "准备";
  readyBtn.classList.toggle("ready", ready);
  startBtn.disabled = !(myId === lobby.hostId && lobby.canStart);
  mapSelect.disabled = myId !== lobby.hostId || lobby.status !== "lobby";
  roundSelect.disabled = myId !== lobby.hostId || lobby.status !== "lobby";

  if (mapSelect.options.length !== lobby.maps.length) {
    mapSelect.innerHTML = "";
    lobby.maps.forEach((map) => {
      const option = document.createElement("option");
      option.value = map.index;
      option.textContent = `${map.index + 1}. ${map.name}`;
      mapSelect.appendChild(option);
    });
  }
  mapSelect.value = lobby.selectedMap;
  roundSelect.value = lobby.selectedRounds;
}

function draw() {
  requestAnimationFrame(draw);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  drawBoard();
  if (!state) {
    drawCenterText("等待玩家加入");
    return;
  }

  drawMap(state.map);
  (state.bullets || []).forEach(drawBullet);
  (state.explosions || []).forEach(drawExplosion);
  state.players.forEach(drawTank);

  drawHud();

  if (state.status === "between") {
    drawCenterText("下一局即将开始");
  } else if (state.status === "lobby" && state.roundNumber > 0) {
    drawCenterText("比赛结束，准备后可开始新比赛");
  }
}

function drawBoard() {
  ctx.fillStyle = "#141820";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = "rgba(255,255,255,0.035)";
  ctx.lineWidth = 1;
  for (let x = 0; x < canvas.width; x += 40) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, canvas.height);
    ctx.stroke();
  }
  for (let y = 0; y < canvas.height; y += 40) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(canvas.width, y);
    ctx.stroke();
  }
}

function drawMap(map) {
  if (!map) return;
  ctx.fillStyle = "#333b49";
  ctx.strokeStyle = "#596579";
  ctx.lineWidth = 3;
  map.walls.forEach((wall) => {
    ctx.fillRect(wall.x, wall.y, wall.w, wall.h);
    ctx.strokeRect(wall.x, wall.y, wall.w, wall.h);
  });
}

function drawTank(player) {
  const tank = player.tank;
  if (!tank) return;
  ctx.save();
  ctx.translate(tank.x, tank.y);
  ctx.rotate(tank.angle);
  ctx.globalAlpha = player.alive ? 1 : 0.28;
  ctx.fillStyle = player.color;
  ctx.strokeStyle = "#101318";
  ctx.lineWidth = 4;
  roundRect(-25, -18, 50, 36, 8);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "#151923";
  ctx.fillRect(2, -11, 28, 22);
  ctx.restore();

  ctx.save();
  ctx.translate(tank.x, tank.y);
  ctx.rotate(tank.turret);
  ctx.globalAlpha = player.alive ? 1 : 0.28;
  ctx.fillStyle = "#f7f3e8";
  roundRect(0, -5, 38, 10, 4);
  ctx.fill();
  ctx.restore();

  ctx.fillStyle = "#f7f3e8";
  ctx.font = "16px sans-serif";
  ctx.textAlign = "center";
  ctx.fillText(player.name, tank.x, tank.y - 34);
}

function drawBullet(bullet) {
  ctx.fillStyle = bullet.color || "#fff";
  ctx.beginPath();
  ctx.arc(bullet.x, bullet.y, 7, 0, Math.PI * 2);
  ctx.fill();
}

function drawExplosion(explosion) {
  const progress = 1 - explosion.ttl / explosion.maxTtl;
  const radius = 18 + progress * 42;
  ctx.save();
  ctx.globalAlpha = 1 - progress;
  const glow = ctx.createRadialGradient(explosion.x, explosion.y, 0, explosion.x, explosion.y, radius);
  glow.addColorStop(0, "#fff4b8");
  glow.addColorStop(0.35, explosion.color || "#ff8c42");
  glow.addColorStop(1, "rgba(255, 80, 40, 0)");
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(explosion.x, explosion.y, radius, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = "#fff4b8";
  ctx.lineWidth = 4;
  for (let i = 0; i < 10; i += 1) {
    const angle = (Math.PI * 2 * i) / 10 + progress * 1.6;
    ctx.beginPath();
    ctx.moveTo(explosion.x + Math.cos(angle) * 16, explosion.y + Math.sin(angle) * 16);
    ctx.lineTo(explosion.x + Math.cos(angle) * radius, explosion.y + Math.sin(angle) * radius);
    ctx.stroke();
  }
  ctx.restore();
}

function drawHud() {
  if (!state?.totalRounds) return;
  ctx.fillStyle = "rgba(0,0,0,0.46)";
  roundRect(16, 16, 190, 40, 8);
  ctx.fill();
  ctx.fillStyle = "#f7f3e8";
  ctx.font = "18px sans-serif";
  ctx.textAlign = "left";
  const roundText = state.roundNumber > 0 ? `第 ${state.roundNumber} / ${state.totalRounds} 局` : `比赛 ${state.totalRounds} 局`;
  ctx.fillText(roundText, 30, 42);
}

function drawCenterText(text) {
  ctx.fillStyle = "rgba(0,0,0,0.48)";
  ctx.fillRect(0, canvas.height / 2 - 42, canvas.width, 84);
  ctx.fillStyle = "#f7f3e8";
  ctx.font = "28px sans-serif";
  ctx.textAlign = "center";
  ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 10);
}

function roundRect(x, y, width, height, radius) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
}

function getMyTank() {
  return state?.players.find((player) => player.id === myId)?.tank;
}

function handleStick(event) {
  event.preventDefault();
  stick.setPointerCapture(event.pointerId);
  const rect = stick.getBoundingClientRect();
  const x = event.clientX - rect.left - rect.width / 2;
  const y = event.clientY - rect.top - rect.height / 2;
  const max = rect.width / 2 - 24;
  const length = Math.min(max, Math.hypot(x, y));
  const angle = Math.atan2(y, x);
  const knobX = Math.cos(angle) * length;
  const knobY = Math.sin(angle) * length;
  knob.style.transform = `translate(${knobX}px, ${knobY}px)`;
  touchVector = { x: knobX / max, y: knobY / max };
}

function resetStick() {
  knob.style.transform = "translate(0, 0)";
  touchVector = { x: 0, y: 0 };
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;"
  })[char]);
}
