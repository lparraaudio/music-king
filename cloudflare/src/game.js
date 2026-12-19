// Music King — lógica del juego (puerto fiel de server.js del despliegue Node).
// Sin dependencias de Node: la aleatoriedad usa crypto.getRandomValues (Web Crypto,
// disponible en Cloudflare Workers). El estado de UNA sala vive en su Durable Object;
// estas funciones operan sobre el objeto `room` en memoria de ese objeto.
//
// Modos: "judge" (con juez), "nojudge" (entre dos, sin robo, -1 si aprietas y no
// aciertas nada), "solo" (individual: la partida dura 120 s en total; los retos
// salen uno tras otro con exposición máx. de 10 s y opción múltiple calificada
// por el servidor; al llegar a cero la partida termina — si hay un quiz abierto
// se puede terminar de responder y cuenta —; ya NO hay meta de 20 en este modo)
// y "race" (🏃 Maratón GRUPAL, v20261217-10: carrera con tablero de 30 casillas
// y dado digital — el Quiz Maratón individual desapareció por orden de Luis:
// «Quita esa opción en individual. Mete el Maratón en grupal». En el Maratón
// grupal los turnos rotan en orden de entrada; en su turno el jugador tira el
// dado (1–6, lo genera el servidor) y responde UNA pregunta suelta formato
// quiz (4 opciones, 10 s, califica la máquina); si acierta, su ficha avanza
// exactamente las casillas del dado; si falla o se le acaba el tiempo, se
// queda. Sin vidas ni juez: el primero en llegar o pasar la casilla 30 gana).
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
// Las partes que se preguntan y puntúan. La DÉCADA se quitó por completo
// (Luis, 2026-12-16: «quita los años… además estaban mal» en los datos):
// cada canción vale 2 puntos — título y artista — en TODOS los modos.
// El catálogo conserva year/decade como dato, pero el juego jamás los
// pregunta, los muestra ni los puntúa.
export const PARTS = ["title", "artist"];
export const SOLO_EXPOSURE_MS = 10000; // el reto de 10 s lo aplica el cliente
export const SOLO_GAME_MS = 120000; // la partida individual (timed) dura 2 minutos en total
export const RACE_GOAL = 30; // casillas del tablero del Maratón grupal: llegar o pasar la 30 gana
export const RACE_QUESTION_MS = SOLO_EXPOSURE_MS; // cada pregunta del Maratón grupal vive 10 s
// Versión del servidor (handshake anti-caché): se expone en CADA estado
// (publicState) y en el salón de récords (/api/records). El cliente la
// compara con su CLIENT_VERSION: si difieren, el teléfono trae un cliente
// viejo en caché (el patrón de fallos de Luis del 2026-12-17: audio, salón
// y atorón eran de un cliente que nunca recibió las correcciones) y la app
// se recarga sola UNA vez a la URL con ?v= nuevo. DEBE coincidir con el
// CLIENT_VERSION de public/app.js y con los ?v= de public/index.html.
export const SERVER_VERSION = "v20261217-13";

// Preguntas del quiz del modo solo (timed) según la categoría del reto:
// Escucha pregunta título y artista; Foto solo el artista; Letra solo el título.
export function soloPartsFor(category) {
  if (category === "foto") return ["artist"];
  if (category === "letra") return ["title"];
  return ["title", "artist"];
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
    mode: "judge", // judge | nojudge | solo | race (🏃 Maratón grupal)
    variant: "timed", // el Individual ya es solo "timed" (el Quiz Maratón individual se quitó en la v10)
    kingId: null,
    challengerId: null,
    queue: [], // ids en la banca, en orden
    duel: null, // {songIndex, songsWon:{id:n}, tiebreak, duelPoints:{id:pts}}
    solo: null, // {songIndex} en modo solo timed
    race: null, // {turnOrder:[ids], turnIndex, positions:{id:n}, stage:"dice"|"question", dice, questionIndex} en el Maratón grupal
    soloDurationMs: null, // duración total de la partida solo timed (def. SOLO_GAME_MS)
    soloStats: {}, // id -> {name, streak, correctTotal, attempted} en modo solo
    startedAt: null, // cuándo empezó la partida (¡A jugar!)
    finishedAt: null,
    elapsedMs: null, // tiempo total al terminar
    newRecords: null, // récords implantados en esta partida (los llena el DO de la sala)
    outbox: [], // eventos de récords pendientes de reenviar al salón global
    usedSongIds: [],
    seedExclude: [], // canciones de la partida inmediata anterior (nota 9): no se sirven hasta agotar el resto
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

function pickSong(room, opts = {}) {
  const pool = songPool();
  const poolIds = new Set(pool.map((s) => s.id));
  const seed = room.seedExclude || [];
  // Nota 9 (no repetición percibida): dentro de la partida ninguna canción se
  // repite hasta agotar el catálogo, y las de la partida inmediata anterior
  // (seedExclude) se sirven solo cuando ya no queda otra cosa: primero se
  // libera la semilla (lo más viejo) y al final se recicla lo ya jugado aquí.
  let free = pool.filter((s) => !room.usedSongIds.includes(s.id) && !seed.includes(s.id));
  if (!free.length) free = pool.filter((s) => !room.usedSongIds.includes(s.id));
  if (!free.length) {
    // Se acabó el catálogo dentro de la partida: se recicla lo de ESTA partida
    // (la semilla sigue excluida si el pool reciclado deja algo fuera de ella).
    room.usedSongIds = room.usedSongIds.filter((id) => !poolIds.has(id));
    free = pool.filter((s) => !seed.includes(s.id));
    if (!free.length) free = pool;
  }
  // Balance 50/50: toca el idioma contrario al de la canción anterior (la
  // primera se decide al azar). Si ese idioma ya no tiene canciones libres en
  // esta partida, se sigue con el otro (y se seguirá intentando en cada sorteo,
  // porque nextLang siempre apunta al contrario de la última canción servida).
  const want = room.nextLang || (randomInt(2) === 0 ? "en" : "es");
  let candidates = free.filter((s) => s.lang === want);
  if (!candidates.length) candidates = free;
  // Defensa LETRA (v7): si el reto que se va a abrir es de letra, dentro de
  // los candidatos del idioma que toca solo pueden salir canciones con
  // línea servible (sin la marca noLyric y con la línea servida —
  // lyricHard || lyric — dejando ≥3 palabras visibles y ≤60% tapado).
  // Luis recibió una línea 100% tapada («▓▓, ▓▓») porque la línea guardada
  // de esa canción ES el título repetido y la máscara lo cubre entero. Si
  // el idioma que toca ya no tiene líneas servibles libres (catálogo casi
  // agotado dentro de la partida), se sortea normal de ese idioma y
  // startRound/startRaceQuestion degradan la categoría a «escucha»: jamás una
  // letra tapada, y ni el balance 50/50 ni la no-repetición se rompen.
  if (opts.needLyric) {
    const servableCandidates = candidates.filter((s) => !s.noLyric && servableLyric(lyricOf(s)));
    if (servableCandidates.length) candidates = servableCandidates;
  }
  const song = candidates[randomInt(candidates.length)];
  room.usedSongIds.push(song.id);
  room.nextLang = song.lang === "en" ? "es" : "en";
  return song;
}

function startRound(room) {
  const idx = room.mode === "solo" ? room.solo.songIndex : room.duel.songIndex;
  const wanted = CATEGORIES[idx % CATEGORIES.length];
  const song = pickSong(room, { needLyric: wanted === "letra" });
  room.round = {
    songId: song.id,
    // Última defensa: si aun con el filtro del sorteo la línea no es
    // servible (pool de letra agotado), el reto se sirve como ESCUCHA.
    category: wanted === "letra" && (song.noLyric || !servableLyric(lyricOf(song))) ? "escucha" : wanted,
    stage: "open", // open | answer | rival | bench | done
    answererId: null,
    answererRole: null, // duel | rival | bench | solo
    firstBuzzerId: null,
    awarded: { title: null, artist: null },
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

// ¿Ya se acabaron los 2 minutos de la partida individual (timed)?
export function soloTimeUp(room) {
  return (
    room.mode === "solo" &&
    room.phase === "playing" &&
    Boolean(room.startedAt) &&
    Date.now() - room.startedAt >= (room.soloDurationMs || SOLO_GAME_MS)
  );
}

// Finalización del timed SIN depender del cliente (nota 5): si el tiempo ya
// se acabó y no hay un quiz abierto esperando confirmación, la partida se
// cierra aquí mismo y los récords quedan en el outbox. La usa el Durable
// Object al leer el estado y al sonar su alarma, para que una partida cuyo
// jugador se fue, se congeló o cerró la pestaña IGUAL deje sus récords.
// Con force=true (la alarma tras su gracia de 30 s) se cierra aunque el
// quiz siga abierto: un cliente desaparecido no va a confirmar nunca.
// Devuelve true si cerró la partida.
export function finalizeSoloIfTimeUp(room, force = false) {
  if (!soloTimeUp(room)) return false;
  if (room.round && room.round.stage === "answer" && !force) return false; // quiz abierto: lo cierra su confirmación (o la alarma con gracia)
  finishPhase(room);
  return true;
}

// ---------- la muerte de la ronda NO depende del cliente (v20261217-6) ----------
// Hasta la v5, una ronda «open» del solo timed solo moría si el cliente
// anfitrión llamaba /api/closeSong (su checkSoloTimeout), y una ronda en
// «answer» solo avanzaba si el jugador confirmaba desde su pantalla. Con un
// cliente viejo, roto o sin la vista de jugador (el disco/quiz del
// anfitrión-jugador se pinta desde un fetch extra que puede fallar), la
// ronda quedaba viva PARA SIEMPRE y «dejaba de haber juego» (Luis,
// 2026-12-17: «desaparece el botón y deja de haber juego», capturas de las
// salas HQSM y TCBQ). Estas dos expiraciones se evalúan EN EL SERVIDOR al
// servir el estado (el Durable Object las corre en cada lectura, como la
// finalización de la nota 5): cualquier cliente, por roto que esté, recibe
// la ronda siguiente en su siguiente poll.
export const SOLO_ANSWER_GRACE_MS = 30000; // el mismo plazo que la gracia de la alarma para un quiz abierto

// Ronda «open» cuyo plazo de 10 s venció sin buzz: canción muerta, con la
// MISMA semántica que el closeSong del cliente (rompe la racha y avanza).
export function expireSoloOpenRoundIfNeeded(room) {
  if (!room || room.mode !== "solo" || room.phase !== "playing" || !room.round) return false;
  if (room.round.stage !== "open") return false;
  if (soloTimeUp(room)) return false; // el fin del tiempo lo cierra finalizeSoloIfTimeUp, no esto
  if (Date.now() - room.round.startedAt < SOLO_EXPOSURE_MS) return false;
  for (const p of room.players) breakStreak(room, p);
  room.round.stage = "done";
  endSong(room);
  return true;
}

// Ronda en «answer» cuyo quiz lleva más de la gracia sin confirmarse (el
// jugador picó el disco y su pantalla perdió el panel, cerró la pestaña o
// su cliente murió): se califica como un confirm TODO MAL — los intentos
// cuentan, la racha se rompe, −1 punto sin piso y el anuncio de siempre —
// y la partida sigue. Sin esto, la ronda no tenía NINGUNA salida hasta
// que se acababan los 2 minutos y vencía la gracia de la alarma.
export function expireSoloAnswerIfNeeded(room) {
  if (!room || room.mode !== "solo" || room.phase !== "playing" || !room.round) return false;
  const r = room.round;
  if (r.stage !== "answer") return false;
  const since = r.answeredAt || r.startedAt;
  if (Date.now() - since < SOLO_ANSWER_GRACE_MS) return false;
  const answerer = getPlayer(room, r.answererId);
  if (!answerer) { r.stage = "done"; endSong(room); return true; }
  const st = soloStatsFor(room, answerer);
  const parts = r.quizParts && r.quizParts.length ? r.quizParts : PARTS;
  for (const part of parts) st.attempted++;
  breakStreak(room, answerer);
  answerer.points -= 1; // sin piso, igual que un confirm todo mal (nota 4)
  const announcement = `¡${answerer.name} apretó y no supo! Pierde 1 punto.`;
  if (soloTimeUp(room)) {
    finishPhase(room);
    room.announcement = announcement;
    return true;
  }
  r.stage = "done";
  endSong(room);
  room.announcement = announcement;
  return true;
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
    // Récord vigente: más respuestas correctas en una partida (la de 2 minutos).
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

// Opción múltiple: solo se generan las partes que pregunta la categoría
// (parts). 4 textos por parte (la correcta + 3 distractores que hacen
// dudar), en orden revuelto, GENERADOS FRESCOS en cada aparición de la
// canción (nota 9: nada se cachea por canción). Cuál es la correcta NO
// sale en options.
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
    }
  }
  return { options, correct };
}

// ---------- estado sanitizado por rol ----------

function playerStatus(room, p) {
  if (room.phase === "lobby") return "lobby";
  if (room.mode === "solo") return "solo";
  if (room.mode === "race") return "race";
  if (p.id === room.kingId) return "king";
  if (p.id === room.challengerId) return "challenger";
  return "bench";
}

// Nivel único difícil: siempre la variante difícil cuando la canción la trae
// (solo las 19 originales); el resto del catálogo cae a la letra/foto normales
// (nunca se sirve undefined).
const lyricOf = (song) => song.lyricHard || song.lyric;
const photoOf = (song) => song.photoHard || song.photo;

// Servibilidad de una línea de LETRA ya enmascarada (v7): cuenta palabras
// visibles (tokens sin ▓) y proporción tapada. Una línea es servible si
// deja ≥3 palabras visibles y ≤60% tapado. La misma regla vive en
// scripts/build-catalog.mjs (control duro al generar el catálogo) y en la
// suite (chequeo permanente).
function lyricStats(lyric) {
  const toks = String(lyric || "").split(/\s+/).filter(Boolean);
  let vis = 0, masked = 0;
  for (const t of toks) { if (t.includes("▓")) masked++; else vis++; }
  return { vis, ratio: toks.length ? masked / toks.length : 1 };
}
function servableLyric(lyric) {
  const st = lyricStats(lyric);
  return st.vis >= 3 && st.ratio <= 0.6;
}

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
    serverVersion: SERVER_VERSION, // handshake anti-caché (ver la constante)
    phase: room.phase,
    mode: room.mode,
    variant: room.variant || "timed",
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
    // Maratón grupal (carrera): el tablero corre por posiciones, no por
    // puntos. turnOrder va en orden de entrada (el orden de los turnos);
    // positions trae a cada jugador con su casilla, en ese mismo orden,
    // para pintar el tablero completo (pantalla principal) y la tira
    // compacta (teléfonos). Se expone también con la partida terminada:
    // son las posiciones finales de la pantalla de cierre.
    race: room.race
      ? {
          goal: RACE_GOAL,
          stage: room.race.stage,
          dice: room.race.dice,
          turnId: room.race.turnOrder[room.race.turnIndex] || null,
          turnName: (getPlayer(room, room.race.turnOrder[room.race.turnIndex]) || {}).name || null,
          questionNumber: room.race.questionIndex + 1,
          positions: room.race.turnOrder
            .map((id) => {
              const p = getPlayer(room, id);
              return p ? { id: p.id, name: p.name, position: room.race.positions[id] || 0 } : null;
            })
            .filter(Boolean),
        }
      : null,
    // Al terminar una partida solo, el cliente guarda los ids jugados para
    // pasarlos como exclusión a la SIGUIENTE partida (nota 9): solo se
    // exponen con la partida ya terminada, cuando ya no sirven para copiar.
    playedSongIds: room.phase === "finished" && room.mode === "solo" ? [...room.usedSongIds] : null,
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
      // Quién ganó el buzz de esta ronda (v7): NO es secreto — todos ven
      // quién apretó — y las vistas de jugador lo necesitan para pintarse
      // verde (ganador) o rojo (los demás) y para saber quién trae el
      // botón «Continuar» en la pausa de duelos.
      firstBuzzerId: room.round.firstBuzzerId != null ? room.round.firstBuzzerId : null,
      answererName: room.round.answererId ? (getPlayer(room, room.round.answererId) || {}).name || null : null,
      awarded: room.round.awarded,
      startedAt: room.round.startedAt,
    };
    if (room.round.category === "letra") r.lyric = lyricOf(song);
    if (room.round.category === "foto") r.photo = photoOf(song);
    // El audio solo lo reproduce la pantalla principal (anfitrión).
    if (role === "host") r.previewUrl = song.previewUrl;
    // Respuestas: SOLO al juez (modo con juez). Sin año ni década: el juego
    // ya no los pregunta ni los muestra en ninguna parte (nota 1). En la
    // carrera NO hay juez: ni siquiera el rol juez recibe respuestas.
    if (role === "judge" && room.mode !== "race") {
      r.answers = { title: song.title, artist: song.artist };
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
      r.confirmAnswers = { title: song.title, artist: song.artist };
    }
    // Modo solo timed: quien apretó el disco recibe las opciones (solo
    // textos, sin ninguna marca de cuál es la correcta); el servidor
    // califica al confirmar. Maratón grupal (carrera): la pregunta y sus
    // opciones van SOLO a quien tiene el turno; los demás ven el material
    // y «respondiendo…», sin respuestas.
    if (room.mode === "solo" && role === "player" && requester && room.round.options) {
      if (room.round.stage === "answer" && requester.id === room.round.answererId) {
        r.options = room.round.options;
      }
    }
    if (room.mode === "race" && role === "player" && requester && room.round.options) {
      if (room.round.stage === "open" && requester.id === room.round.answererId) {
        r.options = room.round.options;
        r.ask = room.round.askPart || null;
      }
    }
    // Al cerrar la canción se revelan las respuestas a todos.
    if (room.round.stage === "done") {
      r.answers = { title: song.title, artist: song.artist };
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

// Calificación del modo solo timed: la máquina califica las elecciones de
// opción múltiple del propio respondedor, SOLO en las partes que la
// categoría pregunta (Escucha: título y artista; Letra: título; Foto:
// artista). +1 por acierto; 0 aciertos en la canción = -1 SIN PISO: los
// puntos pueden quedar negativos y fallar JAMÁS termina ni expulsa — la
// partida solo acaba cuando se acaban los 2 minutos (nota 4; antes el
// Math.max(0, …) se comía el −1 y la partida «se moría» al fallar con 0).
// El conteo de récords es por respuesta. Si el minuto ya expiró con este
// quiz abierto, se califica igual (cuenta) y la partida se cierra al
// terminar: ya no hay meta de 20 en este modo. Al calificar, la ronda se
// cierra y la siguiente abre EN LA MISMA OPERACIÓN (nota 3): el avance no
// depende de ninguna llamada posterior del cliente.
function confirmSolo(room, body) {
  const r = room.round;
  const answerer = authPlayer(room, body.token);
  if (!answerer) throw err("No autorizado");
  if (answerer.id !== r.answererId) throw err("Solo quien respondió puede confirmar sus respuestas");
  const st = soloStatsFor(room, answerer);
  const choices = body.choices || {};
  const parts = r.quizParts && r.quizParts.length ? r.quizParts : PARTS;
  // Marcado instantáneo (v8, nota de Luis: «que te marque si le atinaste
  // o no»): el detalle de la calificación viaja en la RESPUESTA de este
  // confirm — por parte: qué eligió el jugador, cuál era la correcta y si
  // atinó — más las 4 opciones servidas de cada parte, para que el
  // cliente pinte el quiz recién respondido (la elegida con ✓ verde o ✗
  // roja, la correcta resaltada) y el flash «✅ ¡Correcto!» / «❌ Era: …».
  // Antes de confirmar, el cliente jamás ve las correctas: este detalle
  // solo existe tras calificar (requisito de Luis: el dato viene del
  // servidor). Se captura ANTES de avanzar, porque endSong/finishPhase
  // reemplazan la ronda.
  const results = {};
  const options = r.options ? { ...r.options } : null;
  let scored = 0;
  for (const part of parts) {
    st.attempted++;
    const ok = Boolean(r.correct) && choices[part] === r.correct[part];
    results[part] = { chosen: choices[part] != null ? choices[part] : null, correct: r.correct ? r.correct[part] : null, ok };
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
    answerer.points -= 1; // SIN piso (nota 4): puede quedar en -1, -2…
    announcement = `¡${answerer.name} apretó y no supo! Pierde 1 punto.`;
  }
  if (soloTimeUp(room)) {
    // El quiz estaba abierto cuando expiró el minuto: cuenta, y se cierra.
    finishPhase(room);
    if (announcement) room.announcement = announcement;
    return { confirmed: true, scored, penalty: scored === 0, finished: true, results, options };
  }
  r.stage = "done";
  endSong(room);
  if (announcement) room.announcement = announcement;
  return { confirmed: true, scored, penalty: scored === 0, results, options };
}

// ---------- Maratón grupal (carrera con tablero y dado, v20261217-10) ----------
// El turno rota en orden de entrada (race.turnOrder). En su turno el
// jugador tira el dado (acción rollDice: el número 1–6 lo genera el
// SERVIDOR con randomInt) y enseguida le cae UNA pregunta suelta formato
// quiz — la misma unidad del viejo maratón individual: Escucha pregunta
// el título O el artista; Letra, el título; Foto, el artista; 4 opciones
// generadas frescas; 10 s; califica la máquina (acción answer). Si
// acierta, su ficha avanza EXACTAMENTE las casillas del dado; si falla o
// se le acaba el tiempo, se queda donde estaba. Sin vidas: la carrera
// reemplaza a las vidas. El primero en llegar o pasar la casilla
// RACE_GOAL (30) gana y la partida termina.

// Abre la pregunta del turno en curso (tras la tirada del dado).
function startRaceQuestion(room) {
  const race = room.race;
  const idx = race.questionIndex;
  let category = CATEGORIES[idx % CATEGORIES.length];
  const song = pickSong(room, { needLyric: category === "letra" });
  // Última defensa (v7): pool de letra agotado -> la pregunta sale de escucha.
  if (category === "letra" && (song.noLyric || !servableLyric(lyricOf(song)))) category = "escucha";
  const part = category === "letra" ? "title" : category === "foto" ? "artist" : randomInt(2) === 0 ? "title" : "artist";
  const built = buildOptions(song, [part]);
  const turnPlayer = getPlayer(room, race.turnOrder[race.turnIndex]);
  room.round = {
    songId: song.id,
    category,
    stage: "open", // en la carrera "open" = pregunta viva esperando respuesta
    answererId: turnPlayer ? turnPlayer.id : null,
    answererRole: "race",
    firstBuzzerId: null,
    awarded: { title: null, artist: null },
    startedAt: Date.now(), // el cliente calcula con esto los 10 s por pregunta
    options: built.options,
    correct: built.correct,
    quizParts: [part],
    askPart: part,
  };
}

// Cierra el turno en curso y pasa el dado al siguiente en el orden.
function nextRaceTurn(room) {
  room.round = null;
  room.race.dice = null;
  room.race.stage = "dice";
  room.race.turnIndex = (room.race.turnIndex + 1) % room.race.turnOrder.length;
}

// La pregunta viva cuyo plazo de 10 s venció sin respuesta muere EN EL
// SERVIDOR al leer el estado (la misma doctrina de la v6: la muerte de la
// ronda no depende del cliente): quien tenía el turno se queda en su
// casilla y el dado pasa al siguiente. El cliente del jugador también
// reporta el timeout por la acción answer; si el servidor ya avanzó, ese
// reporte llega viejo y se ignora (startedAt ya no coincide).
export function expireRaceQuestionIfNeeded(room) {
  if (!room || room.mode !== "race" || room.phase !== "playing" || !room.race || !room.round) return false;
  if (room.race.stage !== "question" || room.round.stage !== "open") return false;
  if (Date.now() - room.round.startedAt < RACE_QUESTION_MS) return false;
  const turnPlayer = getPlayer(room, room.round.answererId);
  const pos = turnPlayer ? room.race.positions[turnPlayer.id] || 0 : 0;
  nextRaceTurn(room);
  if (turnPlayer) room.announcement = `⏰ ${turnPlayer.name} no respondió a tiempo: se queda en la casilla ${pos}.`;
  return true;
}

// Ids de canciones a excluir al arrancar una partida solo (nota 9): los de
// la partida inmediata anterior del mismo jugador, que el cliente guarda y
// pasa al empezar. Se validan contra el catálogo y se acotan.
function sanitizeExcludeIds(list) {
  if (!Array.isArray(list)) return [];
  const valid = new Set(SONGS.map((s) => s.id));
  const out = [];
  for (const id of list) {
    if (Number.isInteger(id) && valid.has(id) && !out.includes(id)) out.push(id);
    if (out.length >= 2000) break;
  }
  return out;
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
    if (body.mode !== "judge" && body.mode !== "nojudge" && body.mode !== "solo" && body.mode !== "race") throw err("Modo inválido");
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
    room.race = null;
    room.soloStats = {};
    room.startedAt = null;
    room.finishedAt = null;
    room.elapsedMs = null;
    room.newRecords = null;
    room.outbox = [];
    // Nota 9: las canciones de la partida que acaba de terminar se vuelven
    // la semilla de exclusión de la nueva (no se repiten hasta agotar el
    // resto del catálogo).
    room.seedExclude = [...room.usedSongIds];
    room.usedSongIds = [];
    room.nextLang = null;
    room.round = null;
    room.winnerId = null;
    room.announcement = "";
    if (room.mode === "solo") {
      if (room.players.length < 1) throw err("Se necesita al menos 1 jugador");
      room.startedAt = Date.now();
      for (const p of room.players) soloStatsFor(room, p);
      room.phase = "playing";
      // durationMs solo lo inyectan las pruebas, igual que en start; si no
      // viene, se conserva la duración de la partida que terminó (120 s real).
      const d = Number(body.durationMs);
      room.soloDurationMs = Number.isFinite(d) && d >= 1000 && d <= SOLO_GAME_MS ? Math.floor(d) : room.soloDurationMs || SOLO_GAME_MS;
      room.solo = { songIndex: 0 };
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
      // El Individual es SOLO la partida de 2 minutos (el Quiz Maratón
      // individual se quitó en la v10: el Maratón ahora es la carrera
      // grupal). Un cliente viejo que aún mande variant "marathon" recibe
      // la partida timed, sin romperse.
      room.variant = "timed";
      // Nota 9: el cliente puede pasar los ids de su partida inmediata
      // anterior para no repetirlos en esta.
      room.seedExclude = sanitizeExcludeIds(body.excludeIds);
      room.usedSongIds = [];
      room.soloStats = {};
      for (const p of room.players) soloStatsFor(room, p);
      room.phase = "playing";
      // Duración total de la partida: 120 s. durationMs solo lo inyectan las
      // pruebas (1 s..120 s) para simular la expiración sin esperar 2 minutos;
      // el cliente de producción nunca lo manda y manda el valor real.
      const d = Number(body.durationMs);
      room.soloDurationMs = Number.isFinite(d) && d >= 1000 && d <= SOLO_GAME_MS ? Math.floor(d) : SOLO_GAME_MS;
      room.solo = { songIndex: 0 };
      startRound(room);
      return { started: true };
    }
    if (room.mode === "race") {
      // 🏃 Maratón grupal: carrera con tablero y dado. Mínimo 2 jugadores,
      // sin tope. Los turnos rotan en ORDEN DE ENTRADA (el orden de la
      // lista de jugadores) y todas las fichas salen de la casilla 0.
      if (room.players.length < 2) throw err("Se necesitan al menos 2 jugadores");
      room.startedAt = Date.now();
      room.usedSongIds = [];
      room.race = {
        turnOrder: room.players.map((p) => p.id),
        turnIndex: 0,
        positions: Object.fromEntries(room.players.map((p) => [p.id, 0])),
        stage: "dice", // dice (esperando la tirada) | question (pregunta viva)
        dice: null,
        questionIndex: 0,
      };
      room.phase = "playing";
      room.announcement = "";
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
    if (room.mode === "race") throw err("En el maratón no hay disco: tira el dado y responde la pregunta");
    if (room.mode === "solo") {
      if (soloTimeUp(room)) {
        // Se acabaron los 2 minutos y no había quiz abierto: la partida termina aquí.
        finishPhase(room);
        return { buzzed: false, timeUp: true };
      }
      if (r.stage !== "open") throw err("Ahora no se puede tocar el disco");
      r.firstBuzzerId = p.id;
      r.answererRole = "solo";
      r.answererId = p.id;
      r.stage = "answer";
      r.answeredAt = Date.now(); // la gracia del quiz (expireSoloAnswerIfNeeded) corre desde el buzz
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
    const awardedBefore = { title: r.awarded.title, artist: r.awarded.artist };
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
    // Marcado por partes en el anuncio (v8, nota de Luis: «que te marque
    // si le atinaste o no»): tras calificar, el anuncio dice qué acertó y
    // qué falló quien respondió — p. ej. «Ana: ✅ acertó título · ❌ falló
    // artista» — y se queda leyéndose durante la pausa de «Continuar» en
    // TODAS las pantallas. Solo cuentan las partes que estaban en juego
    // para él: una parte ya adjudicada a otro antes de su turno no es ni
    // acierto ni fallo suyo.
    const PART_NAMES = { title: "título", artist: "artista" };
    const marks = [];
    for (const part of PARTS) {
      if (!awardedBefore[part] && r.awarded[part] === answerer.id) marks.push(`✅ acertó ${PART_NAMES[part]}`);
      else if (!awardedBefore[part] && !r.awarded[part]) marks.push(`❌ falló ${PART_NAMES[part]}`);
    }
    if (marks.length) room.announcement = `${answerer.name}: ${marks.join(" · ")}`;
    if (checkWin(room)) return { confirmed: true, scored };

    const remaining = PARTS.filter((part) => !r.awarded[part]);
    if (room.mode === "nojudge") {
      // Entre dos NO hay robo. PAUSA (v7, nota de Luis): la ronda queda
      // resuelta en «done» — el que ganó el buzz en verde, el rival en
      // rojo — pero NO avanza sola: espera el «Continuar» del jugador
      // verde (acción continueRound). Salvaguardas anti-atoro: el
      // anfitrión/juez conservan su closeSong de siempre, y también
      // pueden disparar el mismo continueRound.
      if (scored === 0) {
        answerer.points = Math.max(0, answerer.points - 1);
        if (answerer.id === room.kingId || answerer.id === room.challengerId) {
          room.duel.duelPoints[answerer.id] = Math.max(0, (room.duel.duelPoints[answerer.id] || 0) - 1);
        }
        // El anuncio por partes (v8) ya trae los dos fallos; se le suma
        // la penalización. Sin marcas (defensivo), el texto de siempre.
        room.announcement = marks.length ? `${room.announcement} · ¡Pierde 1 punto!` : `¡${answerer.name} apretó y no supo! Pierde 1 punto.`;
      }
      r.stage = "done";
      return { confirmed: true, scored, penalty: scored === 0, awaitingContinue: true };
    }

    // Modo con juez: se abre la siguiente ventana de robo.
    if (r.answererRole === "duel") r.stage = remaining.length ? "rival" : "done";
    else if (r.answererRole === "rival") r.stage = remaining.length ? "bench" : "done";
    else r.stage = remaining.length ? "bench" : "done";
    r.answererId = null;
    r.answererRole = null;
    return { confirmed: true, scored };
  },

  // «Continuar» de la pausa de duelos (v7): tras la resolución de la ronda
  // (stage "done" — calificación del juez o confirmación del rival, robos
  // incluidos), la siguiente canción NO abre sola: la abre el toque del
  // jugador que ganó el buzz (el de la pantalla verde). Salvaguarda
  // anti-atoro: el anfitrión y el juez también pueden continuarla por esta
  // vía (además de su closeSong de siempre). En el modo solo no aplica:
  // ahí el avance es automático por diseño.
  continueRound(room, body) {
    if (room.mode === "solo") throw err("En el modo solo no hay pausa de continuar");
    if (room.phase !== "playing" || !room.round) throw err("No hay canción en curso");
    const r = room.round;
    if (r.stage !== "done") throw err("La ronda todavía no se resuelve");
    const p = authPlayer(room, body.token);
    const byWinner = Boolean(p) && r.firstBuzzerId != null && p.id === r.firstBuzzerId;
    if (!byWinner && !isHost(room, body.token) && !isJudge(room, body.token)) {
      throw err("Solo quien ganó el buzz puede continuar");
    }
    endSong(room);
    return { continued: true };
  },

  // 🎲 Dado digital del Maratón grupal: lo tira SOLO quien tiene el
  // turno y SOLO en la etapa de dado. El número (1–6) lo genera el
  // SERVIDOR (randomInt, Web Crypto) — ningún cliente lo elige ni lo
  // puede amañar — y enseguida cae la pregunta del turno.
  rollDice(room, body) {
    const p = authPlayer(room, body.token);
    if (!p) throw err("No autorizado");
    if (room.mode !== "race") throw err("Esta sala no es un maratón");
    if (room.phase !== "playing" || !room.race) throw err("La carrera no está en curso");
    if (room.race.stage !== "dice") throw err("El dado ya salió: responde la pregunta");
    const turnId = room.race.turnOrder[room.race.turnIndex];
    if (p.id !== turnId) throw err("No es tu turno");
    const dice = 1 + randomInt(6);
    room.race.dice = dice;
    room.race.stage = "question";
    startRaceQuestion(room);
    room.announcement = `🎲 ${p.name} sacó un ${dice}.`;
    return { dice };
  },

  // Maratón grupal: respuesta DIRECTA a la pregunta viva del turno (sin
  // disco ni buzz). body.choice = el texto tocado; body.timeout = true si
  // se acabaron los 10 s sin responder (no avanza y el turno pasa);
  // body.techSkip = true si el audio no se oye (salto técnico: la
  // pregunta se repone con otra, sin avance ni pérdida de turno).
  // body.startedAt identifica la pregunta: si ya no es la viva (doble
  // toque, panel viejo, o el servidor ya la expiró al leer el estado), la
  // llamada se ignora. Solo responde quien tiene el turno.
  answer(room, body) {
    const p = authPlayer(room, body.token);
    if (!p) throw err("No autorizado");
    if (room.mode !== "race") throw err("Esta sala no es un maratón");
    if (room.phase !== "playing" || !room.race || room.race.stage !== "question" || !room.round) {
      return { ignored: true }; // no hay pregunta viva: reporte tardío, no pasa nada
    }
    const r = room.round;
    if (r.stage !== "open") return { ignored: true };
    if (body.startedAt != null && Number(body.startedAt) !== r.startedAt) {
      return { ignored: true }; // pregunta vieja: ya avanzó
    }
    if (p.id !== r.answererId) throw err("No es tu turno");
    const race = room.race;
    const dice = race.dice || 0;
    if (body.techSkip) {
      race.questionIndex++;
      startRaceQuestion(room);
      room.announcement = "⏭️ Pregunta saltada por problema de audio (no cuenta).";
      return { skipped: true, dice };
    }
    const part = r.askPart;
    // Marcado instantáneo (v8): la respuesta correcta viaja en la
    // respuesta de este answer para que el cliente marque la opción
    // tocada (✓/✗), resalte la correcta y enseñe «Era: …» en el flash.
    // Antes de responder, el cliente no la conoce. Se captura ANTES de
    // avanzar el turno: nextRaceTurn/finishPhase reemplazan la ronda.
    const correctAnswer = r.correct ? r.correct[part] : null;
    if (body.timeout) {
      const pos = race.positions[p.id] || 0;
      nextRaceTurn(room);
      room.announcement = `⏰ ${p.name} no respondió a tiempo: se queda en la casilla ${pos}.`;
      return { timeout: true, correct: false, correctAnswer, dice, position: pos };
    }
    const ok = typeof body.choice === "string" && r.correct && body.choice === r.correct[part];
    race.questionIndex++;
    if (ok) {
      // Avanza EXACTAMENTE las casillas del dado.
      race.positions[p.id] = (race.positions[p.id] || 0) + dice;
      const pos = race.positions[p.id];
      if (pos >= RACE_GOAL) {
        room.winnerId = p.id;
        room.round = null;
        finishPhase(room);
        room.announcement = `🏆 ¡${p.name} llegó a la casilla ${pos} y ganó el Maratón!`;
        return { correct: true, correctAnswer, dice, position: pos, finished: true, winner: p.name };
      }
      nextRaceTurn(room);
      room.announcement = `✅ ${p.name} acertó y avanza ${dice} casilla${dice === 1 ? "" : "s"}: va en la ${pos}.`;
      return { correct: true, correctAnswer, dice, position: pos };
    }
    const pos = race.positions[p.id] || 0;
    nextRaceTurn(room);
    room.announcement = `❌ ${p.name} falló: se queda en la casilla ${pos}.`;
    return { correct: false, correctAnswer, dice, position: pos };
  },

  closeSong(room, body) {
    if (!isHost(room, body.token) && !isJudge(room, body.token)) throw err("No autorizado");
    if (room.phase !== "playing" || !room.round) throw err("No hay canción en curso");
    if (room.mode === "race") {
      // La carrera no usa closeSong: sus preguntas muertas las cierra el
      // servidor al leer el estado (expireRaceQuestionIfNeeded) o el
      // reporte de timeout del propio jugador (acción answer).
      return { closed: false, race: true };
    }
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
