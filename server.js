// Music King — servidor autónomo (solo módulos built-in de Node).
// Estado en memoria (Map de salas). Sincronización por polling JSON.
// Arranque: node server.js  (puerto: process.env.PORT || 3000)
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const SONGS = require("./songs");

const PORT = process.env.PORT || 3000;
const WIN_POINTS = 20;
const SONGS_PER_DUEL = 3;
const PARTS = ["title", "artist", "decade"];

const rooms = new Map();

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ"; // sin letras ambiguas
function makeCode() {
  let c = "";
  do {
    c = "";
    for (let i = 0; i < 4; i++) c += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  } while (rooms.has(c));
  return c;
}
const makeToken = () => crypto.randomBytes(12).toString("hex");
const decadeLabel = (d) => "Años " + String(d).slice(2) + "s";

// ---------- lógica del juego ----------

function newRoom() {
  const room = {
    code: makeCode(),
    judgeCode: makeCode(),
    hostToken: makeToken(),
    judgeToken: null,
    players: [], // {id, name, token, points}
    phase: "lobby", // lobby | playing | finished
    mode: "judge", // judge | nojudge
    kingId: null,
    challengerId: null,
    queue: [], // ids en la banca, en orden
    duel: null, // {songIndex, suddenDeath, duelPoints:{id:pts}}
    usedSongIds: [],
    round: null,
    winnerId: null,
    announcement: "",
    nextPlayerId: 1,
  };
  rooms.set(room.code, room);
  return room;
}

function getPlayer(room, id) {
  return room.players.find((p) => p.id === id) || null;
}

function pickSong(room) {
  const free = SONGS.filter((s) => !room.usedSongIds.includes(s.id));
  const pool = free.length ? free : SONGS; // si se acaban, se reutiliza el catálogo
  if (!free.length) room.usedSongIds = [];
  const song = pool[crypto.randomInt(pool.length)];
  room.usedSongIds.push(song.id);
  return song;
}

function startRound(room) {
  const song = pickSong(room);
  const idx = room.duel.songIndex;
  const category = room.duel.suddenDeath ? "escucha" : ["escucha", "letra", "foto"][idx] || "escucha";
  room.round = {
    songId: song.id,
    category,
    stage: "open", // open | answer | rival | bench | done
    answererId: null,
    answererRole: null, // duel | rival | bench
    firstBuzzerId: null,
    awarded: { title: null, artist: null, decade: null },
  };
  room.announcement = "";
}

function startDuel(room) {
  room.duel = {
    songIndex: 0,
    suddenDeath: false,
    duelPoints: { [room.kingId]: 0, [room.challengerId]: 0 },
  };
  startRound(room);
}

function endDuel(room) {
  const king = room.kingId;
  const chal = room.challengerId;
  const kp = room.duel.duelPoints[king] || 0;
  const cp = room.duel.duelPoints[chal] || 0;
  if (kp === cp) {
    if (!room.duel.suddenDeath) {
      room.duel.suddenDeath = true;
      startRound(room); // canción de muerte súbita
      return;
    }
    // Empate tras muerte súbita: el retador tumba al rey.
    room.queue.push(king);
    room.kingId = chal;
  } else if (cp > kp) {
    room.queue.push(king);
    room.kingId = chal;
  } else {
    room.queue.push(chal);
  }
  room.challengerId = room.queue.shift() || null;
  if (room.challengerId == null) {
    room.phase = "finished";
    return;
  }
  startDuel(room);
}

function endSong(room) {
  if (room.phase !== "playing") return;
  if (room.duel.suddenDeath) return endDuel(room);
  if (room.duel.songIndex >= SONGS_PER_DUEL - 1) return endDuel(room);
  room.duel.songIndex++;
  startRound(room);
}

function checkWin(room) {
  const w = room.players.find((p) => p.points >= WIN_POINTS);
  if (w) {
    room.winnerId = w.id;
    room.phase = "finished";
    return true;
  }
  return false;
}

// ---------- estado sanitizado por rol ----------

function playerStatus(room, p) {
  if (room.phase === "lobby") return "lobby";
  if (p.id === room.kingId) return "king";
  if (p.id === room.challengerId) return "challenger";
  return "bench";
}

function publicState(room, role, requester) {
  const standings = [...room.players]
    .sort((a, b) => b.points - a.points)
    .map((p, i) => ({
      place: i + 1,
      id: p.id,
      name: p.name,
      points: p.points,
      toWin: Math.max(0, WIN_POINTS - p.points),
      status: playerStatus(room, p),
    }));
  const state = {
    code: room.code,
    phase: room.phase,
    mode: room.mode,
    standings,
    playerCount: room.players.length,
    kingId: room.kingId,
    challengerId: room.challengerId,
    queue: room.queue.map((id) => {
      const p = getPlayer(room, id);
      return p ? { id: p.id, name: p.name } : null;
    }).filter(Boolean),
    announcement: room.announcement,
    winner: room.winnerId ? (getPlayer(room, room.winnerId) || {}).name || null : null,
    duel: room.duel
      ? {
          songNumber: Math.min(room.duel.songIndex + 1, SONGS_PER_DUEL),
          suddenDeath: room.duel.suddenDeath,
          duelPoints: room.duel.duelPoints,
        }
      : null,
    round: null,
  };
  if (room.round && room.phase === "playing") {
    const song = SONGS.find((s) => s.id === room.round.songId);
    const r = {
      category: room.round.category,
      stage: room.round.stage,
      answererId: room.round.answererId,
      answererName: room.round.answererId ? (getPlayer(room, room.round.answererId) || {}).name || null : null,
      awarded: room.round.awarded,
    };
    if (room.round.category === "letra") r.lyric = song.lyric;
    if (room.round.category === "foto") r.photo = song.photo;
    // El audio solo lo reproduce la pantalla principal (anfitrión).
    if (role === "host") r.previewUrl = song.previewUrl;
    // Respuestas: SOLO al juez (modo con juez).
    if (role === "judge") {
      r.answers = { title: song.title, artist: song.artist, year: song.year, decade: decadeLabel(song.decade) };
    }
    // Modo sin juez: tras el buzz, el OTRO duelista (confirmador) recibe las respuestas.
    if (
      room.mode === "nojudge" &&
      role === "player" &&
      requester &&
      room.round.stage === "answer" &&
      room.round.answererRole === "duel" &&
      requester.id !== room.round.answererId &&
      (requester.id === room.kingId || requester.id === room.challengerId)
    ) {
      r.confirmAnswers = { title: song.title, artist: song.artist, year: song.year, decade: decadeLabel(song.decade) };
    }
    // Al cerrar la canción se revelan las respuestas a todos.
    if (room.round.stage === "done") {
      r.answers = { title: song.title, artist: song.artist, year: song.year, decade: decadeLabel(song.decade) };
    }
    state.round = r;
  }
  if (role === "player" && requester) {
    state.me = {
      id: requester.id,
      name: requester.name,
      points: requester.points,
      toWin: Math.max(0, WIN_POINTS - requester.points),
      status: playerStatus(room, requester),
    };
  }
  if (role === "host") state.judgeCode = room.judgeCode;
  return state;
}

// ---------- API ----------

function findRoom(code) {
  return rooms.get(String(code || "").toUpperCase().trim()) || null;
}
function authPlayer(room, token) {
  return room.players.find((p) => p.token === token) || null;
}
function isHost(room, token) {
  return token && token === room.hostToken;
}
function isJudge(room, token) {
  return token && room.judgeToken && token === room.judgeToken;
}

const actions = {
  create(body) {
    const room = newRoom();
    return { code: room.code, judgeCode: room.judgeCode, hostToken: room.hostToken };
  },

  join(body) {
    const room = findRoom(body.code);
    if (!room) throw err("Sala no encontrada");
    const name = String(body.name || "").trim();
    if (!name) throw err("Falta el nombre");
    if (room.phase === "finished") throw err("La partida ya terminó");
    const p = { id: room.nextPlayerId++, name, token: makeToken(), points: 0 };
    room.players.push(p);
    if (room.phase === "playing") room.queue.push(p.id); // entra al final de la cola
    return { playerId: p.id, token: p.token, code: room.code };
  },

  hostJoin(body) {
    const room = findRoom(body.code);
    if (!room) throw err("Sala no encontrada");
    if (!isHost(room, body.hostToken)) throw err("No autorizado");
    const name = String(body.name || "").trim();
    if (!name) throw err("Falta el nombre");
    const p = { id: room.nextPlayerId++, name, token: makeToken(), points: 0 };
    room.players.push(p);
    if (room.phase === "playing") room.queue.push(p.id);
    return { playerId: p.id, token: p.token, code: room.code };
  },

  judgeJoin(body) {
    const room = findRoom(body.code);
    if (!room) throw err("Sala no encontrada");
    if (String(body.judgeCode || "").toUpperCase().trim() !== room.judgeCode) throw err("Código de juez incorrecto");
    if (!room.judgeToken) room.judgeToken = makeToken();
    return { judgeToken: room.judgeToken, code: room.code };
  },

  setMode(body) {
    const room = findRoom(body.code);
    if (!room) throw err("Sala no encontrada");
    if (!isHost(room, body.hostToken)) throw err("No autorizado");
    if (body.mode !== "judge" && body.mode !== "nojudge") throw err("Modo inválido");
    room.mode = body.mode;
    return { mode: room.mode };
  },

  start(body) {
    const room = findRoom(body.code);
    if (!room) throw err("Sala no encontrada");
    if (!isHost(room, body.hostToken)) throw err("No autorizado");
    if (room.phase !== "lobby") throw err("La partida ya empezó");
    if (room.players.length < 2) throw err("Se necesitan al menos 2 jugadores");
    // Sorteo aleatorio frente a todos.
    const order = [...room.players];
    for (let i = order.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }
    room.kingId = order[0].id;
    room.challengerId = order[1].id;
    room.queue = order.slice(2).map((p) => p.id);
    room.phase = "playing";
    startDuel(room);
    return { started: true };
  },

  buzz(body) {
    const room = findRoom(body.code);
    if (!room) throw err("Sala no encontrada");
    const p = authPlayer(room, body.token);
    if (!p) throw err("No autorizado");
    if (room.phase !== "playing" || !room.round) throw err("No hay canción en curso");
    const r = room.round;
    if (r.stage === "open") {
      if (p.id !== room.kingId && p.id !== room.challengerId) throw err("Solo los duelistas pueden tocar el disco ahora");
      r.firstBuzzerId = p.id;
      r.answererRole = "duel";
    } else if (r.stage === "rival") {
      const rivalId = p.id === room.kingId || p.id === room.challengerId ? p.id : null;
      if (!rivalId || p.id === r.firstBuzzerId) throw err("Solo el rival puede robar ahora");
      r.answererRole = "rival";
    } else if (r.stage === "bench") {
      if (!room.queue.includes(p.id)) throw err("Solo la banca puede robar ahora");
      r.answererRole = "bench";
    } else {
      throw err("Ahora no se puede tocar el disco");
    }
    r.answererId = p.id;
    r.stage = "answer";
    return { buzzed: true, answererId: p.id };
  },

  confirm(body) {
    const room = findRoom(body.code);
    if (!room) throw err("Sala no encontrada");
    if (room.phase !== "playing" || !room.round) throw err("No hay canción en curso");
    const r = room.round;
    if (r.stage !== "answer") throw err("Nadie está respondiendo");
    const answerer = getPlayer(room, r.answererId);
    if (!answerer) throw err("Jugador no encontrado");

    // Autorización del confirmador.
    if (room.mode === "judge") {
      if (!isJudge(room, body.token)) throw err("Solo el juez puede calificar");
    } else {
      const confirmer = authPlayer(room, body.token);
      if (!confirmer) throw err("No autorizado");
      if (confirmer.id === answerer.id) throw err("No te puedes confirmar a ti mismo");
      if (r.answererRole !== "duel") throw err("En modo sin juez no hay robos que confirmar");
      if (confirmer.id !== room.kingId && confirmer.id !== room.challengerId) throw err("Solo el otro duelista puede confirmar");
    }

    const parts = body.parts || {};
    let scored = 0;
    for (const part of PARTS) {
      if (parts[part] && !r.awarded[part]) {
        r.awarded[part] = answerer.id;
        answerer.points++;
        scored++;
        if (answerer.id === room.kingId || answerer.id === room.challengerId) {
          room.duel.duelPoints[answerer.id] = (room.duel.duelPoints[answerer.id] || 0) + 1;
        }
      }
    }
    if (checkWin(room)) return { confirmed: true, scored };

    const remaining = PARTS.filter((part) => !r.awarded[part]);
    if (room.mode === "nojudge") {
      // Entre dos NO hay robo: la canción se cierra directo.
      let announcement = "";
      if (scored === 0) {
        answerer.points = Math.max(0, answerer.points - 1);
        if (answerer.id === room.kingId || answerer.id === room.challengerId) {
          room.duel.duelPoints[answerer.id] = Math.max(0, (room.duel.duelPoints[answerer.id] || 0) - 1);
        }
        announcement = `¡${answerer.name} apretó y no supo! Pierde 1 punto.`;
      }
      r.stage = "done";
      endSong(room);
      if (announcement) room.announcement = announcement;
      return { confirmed: true, scored, penalty: scored === 0 };
    }

    // Modo con juez: se abre la siguiente ventana de robo.
    if (r.answererRole === "duel") r.stage = remaining.length ? "rival" : "done";
    else if (r.answererRole === "rival") r.stage = remaining.length ? "bench" : "done";
    else r.stage = remaining.length ? "bench" : "done";
    r.answererId = null;
    r.answererRole = null;
    return { confirmed: true, scored };
  },

  closeSong(body) {
    const room = findRoom(body.code);
    if (!room) throw err("Sala no encontrada");
    if (!isHost(room, body.token) && !isJudge(room, body.token)) throw err("No autorizado");
    if (room.phase !== "playing" || !room.round) throw err("No hay canción en curso");
    room.round.stage = "done";
    endSong(room);
    return { closed: true };
  },
};

function err(msg) {
  const e = new Error(msg);
  e.clientError = true;
  return e;
}

// ---------- HTTP ----------

const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml" };
const PUBLIC = path.join(__dirname, "public");

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname === "/api/state" && req.method === "GET") {
    const room = findRoom(url.searchParams.get("code"));
    if (!room) return sendJson(res, 404, { error: "Sala no encontrada" });
    const role = url.searchParams.get("role");
    const token = url.searchParams.get("token") || "";
    let requester = null;
    if (role === "host") {
      if (!isHost(room, token)) return sendJson(res, 403, { error: "No autorizado" });
    } else if (role === "judge") {
      if (!isJudge(room, token)) return sendJson(res, 403, { error: "No autorizado" });
    } else if (role === "player") {
      requester = authPlayer(room, token);
      if (!requester) return sendJson(res, 403, { error: "No autorizado" });
    } else {
      return sendJson(res, 400, { error: "Rol inválido" });
    }
    return sendJson(res, 200, publicState(room, role, requester));
  }

  if (url.pathname.startsWith("/api/") && req.method === "POST") {
    const name = url.pathname.slice(5);
    const fn = actions[name];
    if (!fn) return sendJson(res, 404, { error: "Acción no encontrada" });
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      let body = {};
      try { body = data ? JSON.parse(data) : {}; } catch { return sendJson(res, 400, { error: "JSON inválido" }); }
      try {
        const out = fn(body);
        sendJson(res, 200, out || { ok: true });
      } catch (e) {
        sendJson(res, e.clientError ? 400 : 500, { error: e.message });
      }
    });
    return;
  }

  // Estáticos
  let file = url.pathname === "/" ? "/index.html" : url.pathname;
  const filePath = path.join(PUBLIC, path.normalize(file));
  if (!filePath.startsWith(PUBLIC)) return sendJson(res, 403, { error: "Prohibido" });
  fs.readFile(filePath, (e, content) => {
    if (e) {
      // SPA fallback
      fs.readFile(path.join(PUBLIC, "index.html"), (e2, idx) => {
        if (e2) { res.writeHead(404); return res.end("Not found"); }
        res.writeHead(200, { "Content-Type": MIME[".html"] });
        res.end(idx);
      });
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
    res.end(content);
  });
});

server.listen(PORT, () => {
  console.log(`Music King escuchando en puerto ${PORT}`);
});
