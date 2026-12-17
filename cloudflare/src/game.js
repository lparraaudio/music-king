// Music King — lógica del juego (puerto fiel de server.js del despliegue Node).
// Sin dependencias de Node: la aleatoriedad usa crypto.getRandomValues (Web Crypto,
// disponible en Cloudflare Workers). El estado de UNA sala vive en su Durable Object;
// estas funciones operan sobre el objeto `room` en memoria de ese objeto.
//
// Modos: "judge" (con juez), "nojudge" (entre dos, sin robo, -1 si aprietas y no
// aciertas nada) y "solo" (individual: la partida dura 60 s en total; los retos
// salen uno tras otro con exposición máx. de 10 s y opción múltiple calificada
// por el servidor; al llegar a cero la partida termina — si hay un quiz abierto
// se puede terminar de responder y cuenta —. Ya NO hay meta de 20 en este modo).
//
// Batalla (modos de duelo): serie al mejor de 5 canciones — gana quien gane 3
// canciones; cada canción la gana quien sume más partes (con robos incluidos);
// canción empatada no cuenta para nadie pero consume una de las 5; si tras 5 van
// empatados en canciones, hay desempate con canciones extra hasta que alguien gane una.
//
// Nivel único (decisión de Luis, 2026-12-16): YA NO hay niveles de dificultad.
// El pool es siempre el catálogo completo (todos los tiers, como era «Alta») y
// Letra/Foto usan siempre las variantes difíciles (lyricHard/photoHard) cuando
// la canción las trae — solo las 19 originales de la muestra las traen —, con
// respaldo a las normales lyric/photo (ver lyricOf/photoOf).
//
// Balance de idiomas en vivo: el archivo del catálogo no es 50/50 (61/39), así
// que el sorteo alterna el idioma de cada canción (room.nextLang) para mantener
// la partida mezclada 50% inglés / 50% español que definió Luis. Si el pool de
// un idioma se agota dentro de la partida, se sigue con el otro.
//
// Récords del modo solo: game.js no conoce el Durable Object global de récords;
// deja eventos en room.outbox ({type:"streak"|"game", ...}) y el DO de la sala los
// reenvía tras cada acción (ver index.js).
import SONGS from "./songs.js";

export const WIN_POINTS = 20;
export const BATTLE_SONGS = 5; // serie al mejor de 5
export const BATTLE_WINS_NEEDED = 3;
export const PARTS = ["title", "artist", "decade"];
export const SOLO_EXPOSURE_MS = 10000; // el reto de 10 s lo aplica el cliente
export const SOLO_GAME_MS = 60000; // la partida individual dura 1 minuto en total

// Preguntas del quiz del modo solo según la categoría del reto:
// Escucha pregunta las 3 partes; Foto solo el artista; Letra solo el título.
export function soloPartsFor(category) {
  if (category === "foto") return ["artist"];
  if (category === "letra") return ["title"];
  return ["title", "artist", "decade"];
}

const CATEGORIES = ["escucha", "letra", "foto"];

// ---------- aleatoriedad (Web Crypto) ----------

// Entero uniforme en [0, n) con rechazo para evitar sesgo de módulo.
export function randomInt(n) {
  if (!Number.isInteger(n) || n <= 0) throw new Error("randomInt: n inválido");
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  let x;
  do {
    crypto.getRandomValues(buf);
    x = buf[0];
  } while (x >= limit);
  return x % n;
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ"; // sin letras ambiguas (igual que el original)
export function makeCode() {
  let c = "";
  for (let i = 0; i < 4; i++) c += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return c;
}

// Mismo formato que el original: 12 bytes aleatorios en hex (24 caracteres).
export function makeToken() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const decadeLabel = (d) => "Años " + String(d).slice(2) + "s";

export function err(msg) {
  const e = new Error(msg);
  e.clientError = true;
  return e;
}

// ---------- sala ----------

export function newRoom(code, judgeCode, hostToken) {
  return {
    code,
    judgeCode,
    hostToken,
    judgeToken: null,
    players: [], // {id, name, token, points}
    phase: "lobby", // lobby | playing | finished
    mode: "judge", // judge | nojudge | solo
    kingId: null,
    challengerId: null,
    queue: [], // ids en la banca, en orden
    duel: null, // {songIndex, songsWon:{id:n}, tiebreak, duelPoints:{id:pts}}
    solo: null, // {songIndex} en modo solo
    soloDurationMs: null, // duración total de la partida solo (def. SOLO_GAME_MS)
    soloStats: {}, // id -> {name, streak, correctTotal, attempted} en modo solo
    startedAt: null, // cuándo empezó la partida (¡A jugar!)
    finishedAt: null,
    elapsedMs: null, // tiempo total al terminar
    newRecords: null, // récords implantados en esta partida (los llena el DO de la sala)
    outbox: [], // eventos de récords pendientes de reenviar al salón global
    usedSongIds: [],
    nextLang: null, // idioma que toca sortear (balance 50/50); null = arranque al azar
    round: null,
    winnerId: null,
    announcement: "",
    nextPlayerId: 1,
  };
}

function getPlayer(room, id) {
  return room.players.find((p) => p.id === id) || null;
}

function songPool() {
  return SONGS; // nivel único: siempre el catálogo completo
}

function pickSong(room) {
  const pool = songPool();
  let free = pool.filter((s) => !room.usedSongIds.includes(s.id));
  if (!free.length) {
    // Se acabó el catálogo dentro de la partida: se recicla completo.
    const poolIds = new Set(pool.map((s) => s.id));
    room.usedSongIds = room.usedSongIds.filter((id) => !poolIds.has(id));
    free = pool;
  }
  // Balance 50/50: toca el idioma contrario al de la canción anterior (la
  // primera se decide al azar). Si ese idioma ya no tiene canciones libres en
  // esta partida, se sigue con el otro (y se seguirá intentando en cada sorteo,
  // porque nextLang siempre apunta al contrario de la última canción servida).
  const want = room.nextLang || (randomInt(2) === 0 ? "en" : "es");
  let candidates = free.filter((s) => s.lang === want);
  if (!candidates.length) candidates = free;
  const song = candidates[randomInt(candidates.length)];
  room.usedSongIds.push(song.id);
  room.nextLang = song.lang === "en" ? "es" : "en";
  return song;
}

function startRound(room) {
  const song = pickSong(room);
  const idx = room.mode === "solo" ? room.solo.songIndex : room.duel.songIndex;
  room.round = {
    songId: song.id,
    category: CATEGORIES[idx % CATEGORIES.length],
    stage: "open", // open | answer | rival | bench | done
    answererId: null,
    answererRole: null, // duel | rival | bench | solo
    firstBuzzerId: null,
    awarded: { title: null, artist: null, decade: null },
    startedAt: Date.now(), // el cliente calcula con esto los 10 s del modo solo
    options: null, // opción múltiple del modo solo (solo textos, solo las partes preguntadas)
    correct: null, // respuestas correctas del modo solo (nunca salen de la sala)
    quizParts: null, // partes que pregunta el quiz según la categoría (modo solo)
  };
  room.announcement = "";
}

function startDuel(room) {
  room.duel = {
    songIndex: 0,
    songsWon: { [room.kingId]: 0, [room.challengerId]: 0 },
    tiebreak: false,
    duelPoints: { [room.kingId]: 0, [room.challengerId]: 0 },
  };
  startRound(room);
}

// Quién ganó LA canción en curso: quien tenga más partes adjudicadas entre los
// dos duelistas (las partes robadas por la banca no cuentan para ninguno).
function songWinnerId(room) {
  const counts = { [room.kingId]: 0, [room.challengerId]: 0 };
  for (const part of PARTS) {
    const w = room.round.awarded[part];
    if (w === room.kingId || w === room.challengerId) counts[w]++;
  }
  if (counts[room.kingId] === counts[room.challengerId]) return null; // canción empatada
  return counts[room.kingId] > counts[room.challengerId] ? room.kingId : room.challengerId;
}

function finishPhase(room) {
  room.phase = "finished";
  room.finishedAt = Date.now();
  room.elapsedMs = room.startedAt ? room.finishedAt - room.startedAt : null;
  if (room.mode === "solo") reportSoloGame(room);
}

function endBattle(room, winnerId) {
  const loserId = winnerId === room.kingId ? room.challengerId : room.kingId;
  room.queue.push(loserId); // el perdedor va al final de la cola
  room.kingId = winnerId; // el ganador se queda en la silla
  room.challengerId = room.queue.shift() || null;
  if (room.challengerId == null) {
    finishPhase(room);
    return;
  }
  startDuel(room);
}

function endSong(room) {
  if (room.phase !== "playing") return;
  if (room.mode === "solo") {
    room.solo.songIndex++;
    startRound(room);
    return;
  }
  // Batalla: se anota la canción y se decide si la batalla terminó.
  const winner = songWinnerId(room);
  if (winner) room.duel.songsWon[winner] = (room.duel.songsWon[winner] || 0) + 1;
  const kw = room.duel.songsWon[room.kingId] || 0;
  const cw = room.duel.songsWon[room.challengerId] || 0;
  const played = room.duel.songIndex + 1;
  if (kw >= BATTLE_WINS_NEEDED || cw >= BATTLE_WINS_NEEDED) {
    return endBattle(room, kw > cw ? room.kingId : room.challengerId);
  }
  if (played >= BATTLE_SONGS) {
    if (kw !== cw) return endBattle(room, kw > cw ? room.kingId : room.challengerId);
    room.duel.tiebreak = true; // empatados tras 5: canciones extra hasta que alguien gane una
  }
  room.duel.songIndex++;
  startRound(room);
}

function checkWin(room) {
  const w = room.players.find((p) => p.points >= WIN_POINTS);
  if (w) {
    room.winnerId = w.id;
    finishPhase(room);
    return true;
  }
  return false;
}

// ---------- modo solo: estadísticas y eventos de récords ----------

function soloStatsFor(room, p) {
  if (!room.soloStats[p.id]) room.soloStats[p.id] = { name: p.name, streak: 0, correctTotal: 0, attempted: 0 };
  return room.soloStats[p.id];
}

// ¿Ya se acabó el minuto de la partida individual?
export function soloTimeUp(room) {
  return (
    room.mode === "solo" &&
    room.phase === "playing" &&
    Boolean(room.startedAt) &&
    Date.now() - room.startedAt >= (room.soloDurationMs || SOLO_GAME_MS)
  );
}

// Romper la racha en curso: el valor alcanzado se ofrece como candidato a récord.
function breakStreak(room, p) {
  const st = soloStatsFor(room, p);
  if (st.streak > 0) room.outbox.push({ type: "streak", name: p.name, value: st.streak });
  st.streak = 0;
}

function reportSoloGame(room) {
  for (const p of room.players) {
    const st = room.soloStats[p.id];
    if (!st) continue;
    if (st.streak > 0) room.outbox.push({ type: "streak", name: p.name, value: st.streak });
    // Récord vigente: más respuestas correctas en una partida (la de 1 minuto).
    // El antiguo récord de "menor tiempo a 20" ya no se reporta ni se usa.
    room.outbox.push({ type: "game", name: p.name, correctTotal: st.correctTotal });
  }
}

// Valores distintos por idioma, precomputados UNA vez al cargar el módulo:
// con un catálogo de 1,000+ canciones, reconstruir estos Sets en cada buzz
// sería trabajo absurdo por petición. Sirven para los distractores de la
// opción múltiple, que salen preferentemente del MISMO idioma de la canción
// en juego (si un idioma no alcanzara, se completa con el resto del catálogo).
function distinctByLang(get) {
  const byLang = { en: [], es: [], other: [] };
  const seen = { en: new Set(), es: new Set(), other: new Set() };
  for (const s of SONGS) {
    const bucket = s.lang === "en" || s.lang === "es" ? s.lang : "other";
    const v = get(s);
    if (!seen[bucket].has(v)) {
      seen[bucket].add(v);
      byLang[bucket].push(v);
    }
  }
  byLang.all = [...new Set([...byLang.en, ...byLang.es, ...byLang.other])];
  return byLang;
}
const TITLE_POOL = distinctByLang((s) => s.title);
const ARTIST_POOL = distinctByLang((s) => s.artist);
const DECADE_POOL = distinctByLang((s) => decadeLabel(s.decade));

// Índices extra para distractores QUE HAGAN DUDAR (precomputados una vez):
// títulos por artista, y títulos/artistas por idioma+década.
function indexBy(keyFn, get) {
  const map = new Map();
  for (const s of SONGS) {
    const k = keyFn(s);
    if (!map.has(k)) map.set(k, []);
    const v = get(s);
    if (!map.get(k).includes(v)) map.get(k).push(v);
  }
  return map;
}
const TITLES_BY_ARTIST = indexBy((s) => s.artist, (s) => s.title);
const TITLES_BY_LANG_DECADE = indexBy((s) => s.lang + "|" + s.decade, (s) => s.title);
const ARTISTS_BY_LANG_DECADE = indexBy((s) => s.lang + "|" + s.decade, (s) => s.artist);

// Acumula hasta 3 valores distintos del correcto recorriendo listas en orden
// de preferencia (cada lista se baraja antes de tomar).
function take3(correct, lists) {
  const out = [];
  for (const list of lists) {
    for (const v of shuffle(list || [])) {
      if (out.length >= 3) return out;
      if (v !== correct && !out.includes(v)) out.push(v);
    }
  }
  return out;
}

// 3 distractores distintos del valor correcto, preferentemente del mismo idioma.
function pickDistractors(pool, correct, lang) {
  const out = shuffle((pool[lang] || []).filter((v) => v !== correct)).slice(0, 3);
  if (out.length < 3) {
    const rest = shuffle(pool.all.filter((v) => v !== correct && !out.includes(v)));
    out.push(...rest.slice(0, 3 - out.length));
  }
  return out;
}

// Distractores de TÍTULO que hacen dudar: primero otras canciones DEL MISMO
// ARTISTA (¿cuál de estas rolas de este artista es?); si no alcanzan, mismo
// idioma y misma década; luego mismo idioma; luego todo el catálogo.
function pickTitleDistractors(song) {
  return take3(song.title, [
    TITLES_BY_ARTIST.get(song.artist) || [],
    TITLES_BY_LANG_DECADE.get(song.lang + "|" + song.decade) || [],
    TITLE_POOL[song.lang] || [],
    TITLE_POOL.all,
  ]);
}

// Distractores de ARTISTA que hacen dudar: mismo idioma y misma década, con
// bono a los nombres parecidos (misma palabra inicial: «Luis…», «Los…», «The…»);
// luego el resto de esa década; luego mismo idioma; luego todo el catálogo.
const firstWord = (name) =>
  String(name).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/\s+/)[0];
function pickArtistDistractors(song) {
  const sameDecade = ARTISTS_BY_LANG_DECADE.get(song.lang + "|" + song.decade) || [];
  const fw = firstWord(song.artist);
  const similar = sameDecade.filter((a) => a !== song.artist && firstWord(a) === fw);
  const restDecade = sameDecade.filter((a) => a !== song.artist && !similar.includes(a));
  return take3(song.artist, [similar, restDecade, ARTIST_POOL[song.lang] || [], ARTIST_POOL.all]);
}

// Opción múltiple del modo solo: solo se generan las partes que pregunta la
// categoría (parts). 4 textos por parte (la correcta + 3 distractores que
// hacen dudar), en orden revuelto. Cuál es la correcta NO sale en options.
function buildOptions(song, parts) {
  const options = {};
  const correct = {};
  for (const part of parts) {
    if (part === "title") {
      correct.title = song.title;
      options.title = shuffle([song.title, ...pickTitleDistractors(song)]);
    } else if (part === "artist") {
      correct.artist = song.artist;
      options.artist = shuffle([song.artist, ...pickArtistDistractors(song)]);
    } else if (part === "decade") {
      const cd = decadeLabel(song.decade);
      correct.decade = cd;
      options.decade = shuffle([cd, ...pickDistractors(DECADE_POOL, cd, song.lang)]);
    }
  }
  return { options, correct };
}

// ---------- estado sanitizado por rol ----------

function playerStatus(room, p) {
  if (room.phase === "lobby") return "lobby";
  if (room.mode === "solo") return "solo";
  if (p.id === room.kingId) return "king";
  if (p.id === room.challengerId) return "challenger";
  return "bench";
}

// Nivel único difícil: siempre la variante difícil cuando la canción la trae
// (solo las 19 originales); el resto del catálogo cae a la letra/foto normales
// (nunca se sirve undefined).
const lyricOf = (song) => song.lyricHard || song.lyric;
const photoOf = (song) => song.photoHard || song.photo;

export function publicState(room, role, requester) {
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
    startedAt: room.startedAt,
    elapsedMs: room.phase === "finished" ? room.elapsedMs : null,
    newRecords: room.phase === "finished" ? room.newRecords : null,
    duel: room.duel
      ? {
          songNumber: room.duel.songIndex + 1,
          songsWon: room.duel.songsWon,
          tiebreak: room.duel.tiebreak,
          duelPoints: room.duel.duelPoints,
          kingName: (getPlayer(room, room.kingId) || {}).name || null,
          challengerName: (getPlayer(room, room.challengerId) || {}).name || null,
        }
      : null,
    solo: room.solo
      ? {
          songNumber: room.solo.songIndex + 1,
          durationMs: room.soloDurationMs || SOLO_GAME_MS,
          endsAt: room.startedAt ? room.startedAt + (room.soloDurationMs || SOLO_GAME_MS) : null,
        }
      : null,
    // Resultado final del modo solo: respuestas correctas de intentadas y puntos.
    soloResult:
      room.phase === "finished" && room.mode === "solo"
        ? room.players.map((p) => {
            const st = room.soloStats[p.id] || { correctTotal: 0, attempted: 0 };
            return { id: p.id, name: p.name, correct: st.correctTotal, attempted: st.attempted, points: p.points };
          })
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
      startedAt: room.round.startedAt,
    };
    if (room.round.category === "letra") r.lyric = lyricOf(song);
    if (room.round.category === "foto") r.photo = photoOf(song);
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
    // Modo solo: quien apretó el disco recibe las opciones (solo textos, sin
    // ninguna marca de cuál es la correcta); el servidor califica al confirmar.
    if (
      room.mode === "solo" &&
      role === "player" &&
      requester &&
      room.round.stage === "answer" &&
      requester.id === room.round.answererId &&
      room.round.options
    ) {
      r.options = room.round.options;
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

// ---------- autenticación ----------

export function authPlayer(room, token) {
  return room.players.find((p) => p.token === token) || null;
}
export function isHost(room, token) {
  return Boolean(token) && token === room.hostToken;
}
export function isJudge(room, token) {
  return Boolean(token) && Boolean(room.judgeToken) && token === room.judgeToken;
}

// ---------- acciones (misma API que server.js; `room` ya viene resuelto) ----------
// En el original cada acción empezaba con findRoom(body.code) y lanzaba
// "Sala no encontrada" si no existía; aquí eso lo garantiza el Durable Object
// antes de llamar la acción, con el mismo mensaje y el mismo status (400).

// Calificación del modo solo: la máquina califica las elecciones de opción
// múltiple del propio respondedor, SOLO en las partes que la categoría
// pregunta (Escucha: 3; Letra: título; Foto: artista). +1 por acierto;
// 0 aciertos en la canción = -1. El conteo de récords es por respuesta.
// Si el minuto ya expiró con este quiz abierto, se califica igual (cuenta)
// y la partida se cierra al terminar: ya no hay meta de 20 en este modo.
function confirmSolo(room, body) {
  const r = room.round;
  const answerer = authPlayer(room, body.token);
  if (!answerer) throw err("No autorizado");
  if (answerer.id !== r.answererId) throw err("Solo quien respondió puede confirmar sus respuestas");
  const st = soloStatsFor(room, answerer);
  const choices = body.choices || {};
  const parts = r.quizParts && r.quizParts.length ? r.quizParts : PARTS;
  let scored = 0;
  for (const part of parts) {
    st.attempted++;
    const ok = Boolean(r.correct) && choices[part] === r.correct[part];
    if (ok) {
      r.awarded[part] = answerer.id;
      answerer.points++;
      scored++;
      st.streak++;
      st.correctTotal++;
    } else {
      breakStreak(room, answerer); // una respuesta incorrecta rompe la racha
    }
  }
  let announcement = "";
  if (scored === 0) {
    answerer.points = Math.max(0, answerer.points - 1);
    announcement = `¡${answerer.name} apretó y no supo! Pierde 1 punto.`;
  }
  if (soloTimeUp(room)) {
    // El quiz estaba abierto cuando expiró el minuto: cuenta, y se cierra.
    finishPhase(room);
    if (announcement) room.announcement = announcement;
    return { confirmed: true, scored, penalty: scored === 0, finished: true };
  }
  r.stage = "done";
  endSong(room);
  if (announcement) room.announcement = announcement;
  return { confirmed: true, scored, penalty: scored === 0 };
}

export const actions = {
  join(room, body) {
    const name = String(body.name || "").trim();
    if (!name) throw err("Falta el nombre");
    if (room.phase === "finished") throw err("La partida ya terminó");
    const p = { id: room.nextPlayerId++, name, token: makeToken(), points: 0 };
    room.players.push(p);
    if (room.phase === "playing" && room.mode !== "solo") room.queue.push(p.id); // entra al final de la cola
    return { playerId: p.id, token: p.token, code: room.code };
  },

  hostJoin(room, body) {
    if (!isHost(room, body.hostToken)) throw err("No autorizado");
    const name = String(body.name || "").trim();
    if (!name) throw err("Falta el nombre");
    const p = { id: room.nextPlayerId++, name, token: makeToken(), points: 0 };
    room.players.push(p);
    if (room.phase === "playing" && room.mode !== "solo") room.queue.push(p.id);
    return { playerId: p.id, token: p.token, code: room.code };
  },

  judgeJoin(room, body) {
    if (String(body.judgeCode || "").toUpperCase().trim() !== room.judgeCode) throw err("Código de juez incorrecto");
    if (!room.judgeToken) room.judgeToken = makeToken();
    return { judgeToken: room.judgeToken, code: room.code };
  },

  setMode(room, body) {
    if (!isHost(room, body.hostToken)) throw err("No autorizado");
    if (body.mode !== "judge" && body.mode !== "nojudge" && body.mode !== "solo") throw err("Modo inválido");
    room.mode = body.mode;
    return { mode: room.mode };
  },

  // «Volver a intentarlo» de la pantalla final (solo el anfitrión, solo con la
  // partida terminada). Se conserva la sala entera — jugadores con sus tokens,
  // modo y juez — y se limpia únicamente lo de la partida que acabó:
  // - Individual: la partida nueva arranca de inmediato (misma duración),
  //   sin pasar por el lobby.
  // - Duelos (con/sin juez): la sala vuelve al lobby con puntos en cero,
  //   lista para otro sorteo con «¡A jugar!».
  playAgain(room, body) {
    if (!isHost(room, body.hostToken)) throw err("No autorizado");
    if (room.phase !== "finished") throw err("La partida todavía no termina");
    for (const p of room.players) p.points = 0;
    room.kingId = null;
    room.challengerId = null;
    room.queue = [];
    room.duel = null;
    room.solo = null;
    room.soloStats = {};
    room.startedAt = null;
    room.finishedAt = null;
    room.elapsedMs = null;
    room.newRecords = null;
    room.outbox = [];
    room.usedSongIds = [];
    room.nextLang = null;
    room.round = null;
    room.winnerId = null;
    room.announcement = "";
    if (room.mode === "solo") {
      if (room.players.length < 1) throw err("Se necesita al menos 1 jugador");
      // durationMs solo lo inyectan las pruebas, igual que en start; si no
      // viene, se conserva la duración de la partida que terminó (60 s real).
      const d = Number(body.durationMs);
      room.soloDurationMs = Number.isFinite(d) && d >= 1000 && d <= SOLO_GAME_MS ? Math.floor(d) : room.soloDurationMs || SOLO_GAME_MS;
      room.startedAt = Date.now();
      room.solo = { songIndex: 0 };
      for (const p of room.players) soloStatsFor(room, p);
      room.phase = "playing";
      startRound(room);
      return { restarted: true, phase: room.phase };
    }
    room.phase = "lobby";
    return { restarted: true, phase: room.phase };
  },

  start(room, body) {
    if (!isHost(room, body.hostToken)) throw err("No autorizado");
    if (room.phase !== "lobby") throw err("La partida ya empezó");
    room.newRecords = null;
    room.outbox = [];
    if (room.mode === "solo") {
      if (room.players.length < 1) throw err("Se necesita al menos 1 jugador");
      room.startedAt = Date.now();
      // Duración total de la partida: 60 s. durationMs solo lo inyectan las
      // pruebas (1 s..60 s) para simular la expiración sin esperar un minuto;
      // el cliente de producción nunca lo manda y manda el valor real.
      const d = Number(body.durationMs);
      room.soloDurationMs = Number.isFinite(d) && d >= 1000 && d <= SOLO_GAME_MS ? Math.floor(d) : SOLO_GAME_MS;
      room.solo = { songIndex: 0 };
      room.soloStats = {};
      for (const p of room.players) soloStatsFor(room, p);
      room.phase = "playing";
      startRound(room);
      return { started: true };
    }
    if (room.players.length < 2) throw err("Se necesitan al menos 2 jugadores");
    room.startedAt = Date.now();
    // Sorteo aleatorio frente a todos.
    const order = [...room.players];
    for (let i = order.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }
    room.kingId = order[0].id;
    room.challengerId = order[1].id;
    room.queue = order.slice(2).map((p) => p.id);
    room.phase = "playing";
    startDuel(room);
    return { started: true };
  },

  buzz(room, body) {
    const p = authPlayer(room, body.token);
    if (!p) throw err("No autorizado");
    if (room.phase !== "playing" || !room.round) throw err("No hay canción en curso");
    const r = room.round;
    if (room.mode === "solo") {
      if (soloTimeUp(room)) {
        // Se acabó el minuto y no había quiz abierto: la partida termina aquí.
        finishPhase(room);
        return { buzzed: false, timeUp: true };
      }
      if (r.stage !== "open") throw err("Ahora no se puede tocar el disco");
      r.firstBuzzerId = p.id;
      r.answererRole = "solo";
      r.answererId = p.id;
      r.stage = "answer";
      // Se generan las opciones al abrirse la fase de respuesta, SOLO para la
      // parte que pregunta la categoría; las correctas quedan guardadas solo
      // dentro de la sala.
      const song = SONGS.find((s) => s.id === r.songId);
      r.quizParts = soloPartsFor(r.category);
      const built = buildOptions(song, r.quizParts);
      r.correct = built.correct;
      r.options = built.options;
      return { buzzed: true, answererId: p.id };
    }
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

  confirm(room, body) {
    if (room.phase !== "playing" || !room.round) throw err("No hay canción en curso");
    const r = room.round;
    if (r.stage !== "answer") throw err("Nadie está respondiendo");
    const answerer = getPlayer(room, r.answererId);
    if (!answerer) throw err("Jugador no encontrado");

    if (room.mode === "solo") return confirmSolo(room, body);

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

  closeSong(room, body) {
    if (!isHost(room, body.token) && !isJudge(room, body.token)) throw err("No autorizado");
    if (room.phase !== "playing" || !room.round) throw err("No hay canción en curso");
    if (room.mode === "solo") {
      if (room.round.stage === "answer") {
        // Hay un quiz abierto: no se cierra por aquí; se resuelve al confirmar
        // (y si el minuto ya expiró, la confirmación cierra la partida).
        return { closed: false, pendingQuiz: true };
      }
      if (soloTimeUp(room)) {
        // Se acabó el minuto sin quiz abierto: la partida termina. La canción
        // en curso la cortó el reloj de la partida, no un fallo: la racha se
        // conserva y se reporta al cerrar (reportSoloGame la ofrece entera).
        finishPhase(room);
        return { closed: true, finished: true };
      }
      if (room.round.stage === "open" && !body.techSkip) {
        // Canción muerta: se acabaron los 10 s sin que nadie apretara; rompe la racha.
        // Con techSkip (el audio no cargó/sonó) NO hay castigo: ni puntos ni racha.
        for (const p of room.players) breakStreak(room, p);
      }
    }
    room.round.stage = "done";
    endSong(room);
    return { closed: true };
  },
};
