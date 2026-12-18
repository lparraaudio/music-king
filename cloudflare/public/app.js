// Music King — cliente (polling cada 1s contra /api/state)
"use strict";

const app = document.getElementById("app");
const audio = document.getElementById("audio");

// Versión del cliente: se muestra discreta al pie de la pantalla de modos y
// de la pantalla final, y DEBE coincidir con el ?v= de index.html y con el
// SERVER_VERSION del servidor (src/game.js): se suben juntos en cada
// despliegue. Si el servidor anuncia otra versión, este cliente está viejo
// (caché del teléfono) y la app se recarga sola una vez (checkServerVersion).
const CLIENT_VERSION = "v20261217-11";

// ---------- storage blindado ----------
// TODO acceso a localStorage va envuelto en try/catch: un webview que lanza
// al leer/escribir (modo privado, permisos, cuota) o un valor corrupto NO
// pueden matar el script entero ni la cadena de entrada. Antes, la línea de
// restauración de sesión no tenía red: un «mk-session» corrupto dejaba la
// página muerta en silencio — un «no pasa nada» más.
function storageGet(key) { try { return localStorage.getItem(key); } catch { return null; } }
function storageSet(key, value) { try { localStorage.setItem(key, value); } catch { /* sin storage: se sigue en memoria */ } }
// La sesión guardada solo se acepta con la forma esperada
// ({role: host|player|judge, code, token} + playerToken/name opcionales).
// Cualquier otra cosa se descarta y se aterriza en el inicio limpio.
function loadSession() {
  const raw = storageGet("mk-session");
  if (!raw) return null;
  let s = null;
  try { s = JSON.parse(raw); } catch { s = null; }
  const ok = s && typeof s === "object" &&
    (s.role === "host" || s.role === "player" || s.role === "judge") &&
    typeof s.code === "string" && s.code !== "" &&
    typeof s.token === "string" && s.token !== "";
  if (!ok) { storageSet("mk-session", "null"); return null; }
  if (s.playerToken != null && typeof s.playerToken !== "string") delete s.playerToken;
  if (s.name != null && typeof s.name !== "string") delete s.name;
  return s;
}
let session = loadSession(); // {role, code, token, playerToken, name}
let state = null;
let pollTimer = null;
let confirmParts = { title: false, artist: false };
let confirmKey = "";
let answersRevealed = false;
let revealKey = "";
let currentSongKey = "";
let helpPlaying = false;
// Modo solo: elecciones de opción múltiple y control del reto de 10 s.
// Viven FUERA del DOM a propósito: el render de cada segundo reconstruye el
// innerHTML y destruiría cualquier estado guardado en la pantalla.
let quizChoices = {};
let quizKey = "";
let soloCloseKey = ""; // clave de la ronda ya cerrada por tiempo (una sola vez)
const SOLO_MS = 10000;
// Envío del quiz (nota 3): el Confirmar se deshabilita mientras envía y un
// fallo se pinta EN EL PANEL (nada de alert invisible): las elecciones se
// conservan y basta tocar Confirmar otra vez.
let quizSending = false;
let quizError = "";
// Carrera (Maratón grupal): envío de la respuesta directa y reloj de timeout por pregunta.
let raceSending = false;
let raceError = "";
let raceTimeoutKey = ""; // pregunta ya reportada como timeout (una sola vez)
let raceRolling = false; // el dado está girando (animación local mientras el servidor responde)
// Simplificación de la entrada (2026-12-16): el inicio son 3 botones enormes y
// las secciones de grupo/juez se despliegan solo al tocarlos.
let homeSection = null; // null | "group" | "judge"
let quickPrevia = false; // pantalla previa simple del camino rápido individual
// ---------- render por firma: la pantalla se CONSTRUYE solo si cambia ----------
// El bug del parpadeo/brinco (2026-12-16, tras el rediseño): render()
// reconstruía TODO el DOM (innerHTML completo) en CADA tick del polling
// (1 s), y la clase de animación de entrada «screen-in» nunca se quitaba de
// #app, así que cada reconstrucción reproducía el fade/slide de entrada sobre
// toda la pantalla: parpadeo perpetuo, botones reemplazados a mitad de toque
// («no se puede avanzar»), la foto recreada y el scroll reseteado («se siente
// como si se estuviera actualizando»). La pantalla final no parpadeaba porque
// su dedupe por JSON frenaba las reconstrucciones, y el inicio tampoco
// (sin sesión no hay polling): por eso la verificación con perfil limpio, que
// aterrizaba en esas pantallas, no lo vio.
//
// Arquitectura actual:
// - La pantalla se construye (innerHTML) SOLO cuando cambia su FIRMA
//   (screenSig + uiSig). La firma contiene ÚNICAMENTE identidad de pantalla:
//   valores que cambian por EVENTOS (acciones del usuario o del servidor),
//   jamás valores derivados del reloj (nada de endsAt/restantes/transcurridos:
//   un campo que avanza con el tiempo haría «cambiar» la firma en cada tick y
//   reabriría el bucle de reconstrucciones).
// - En los ticks de la MISMA pantalla, tickUpdate() actualiza EN SITIO solo
//   los textos que sí corren con el reloj (cuenta de los 2 minutos, cuenta de los
//   10 s, puntos) y estados puntuales (disco, aviso de audio): no se reemplaza
//   ningún nodo estructural, así que nada brinca, nada se recarga y los
//   botones responden al primer toque sin guardas de foco/pulsación.
// - La animación de entrada se reproduce solo al cambiar la pantalla y la
//   clase se RETIRA al terminar (~700 ms): si quedara puesta, cualquier
//   reconstrucción posterior volvería a animar todos los hijos.
//
// La firma también conserva el arreglo del bug de iOS («le pico a Individual
// y no pasa nada»): un cambio de pantalla se pinta SIEMPRE, sin importar que
// un input conserve el foco (Safari no lo suelta al tocar un botón); y lo que
// el usuario esté escribiendo sobrevive a cualquier reconstrucción gracias a
// captureInputs/restoreInputs.
let lastFullSig = ""; // firma completa de lo último construido ("" = nada aún)
let lastScreenSig = ""; // solo la parte de pantalla, para la animación de entrada
function screenSig() {
  if (!session) return "home";
  if (!state) return "loading";
  const r = state.round;
  const rk = r ? [r.startedAt || "", r.stage || "", r.answererId || "", r.category || ""].join(":") : "-";
  // Carrera (v10): el turno, la etapa, el dado y las posiciones cambian
  // por EVENTOS (tirada, respuesta, expiración del servidor), nunca por
  // reloj: son identidad de pantalla y deben disparar la reconstrucción.
  const race = state.race;
  const racek = race ? [race.turnId || "", race.stage || "", race.dice == null ? "-" : race.dice, (race.positions || []).map((p) => p.position).join(",")].join(":") : "";
  return [
    session.role,
    quickPrevia ? "previa" : "",
    state.phase || "",
    state.mode || "",
    state.variant || "",
    state.announcement || "",
    state.playerCount || 0,
    session.playerToken ? "hp" : "",
    rk,
    racek,
    state.winner || "",
  ].join("|");
}
// Estado de UI del propio cliente que cambia el CONTENIDO de la pantalla sin
// cambiar el estado del servidor: revelar respuestas, marcas de confirmación
// y elecciones del quiz. También es por eventos (toques), nunca por reloj.
function uiSig() {
  return [
    answersRevealed ? "rev:" + revealKey : "",
    confirmKey + ":" + (confirmParts.title ? 1 : 0) + (confirmParts.artist ? 1 : 0),
    quizKey + ":" + ["title", "artist"].map((p) => quizChoices[p] || "").join(","),
    quizSending ? "qs" : "",
    quizError || "",
    raceSending ? "ms" : "",
    raceError || "",
    raceRolling ? "dr" : "",
    homeSection || "",
  ].join("|");
}
// Firma de la VISTA DE JUGADOR del anfitrión (state.playerView, que llega
// por un fetch EXTRA tras el estado principal). Hasta la v5 la firma NO la
// incluía: si ese fetch fallaba justo en el tick que construía la pantalla
// (recarga a media ronda, pestañeo de red), la vista combinada se pintaba
// SIN disco, SIN quiz y SIN HUD — y cuando el fetch se curaba al segundo
// siguiente, render() concluía «misma pantalla» y jamás reponía la sección
// del jugador: «desaparece el botón y deja de haber juego» (Luis,
// 2026-12-17, salas HQSM y TCBQ; reproducido en el harness). Solo identidad
// estructural (presencia, «me», ronda y opciones): los puntos NO van aquí
// porque tickUpdate ya los actualiza en sitio (escenario 38).
function pvSig() {
  const pv = state && state.playerView;
  if (!pv) return "nopv";
  const r = pv.round || {};
  return ["pv", pv.me ? pv.me.id : "-", r.startedAt || "", r.stage || "", r.answererId || "", r.options ? "opts" : ""].join(":");
}
function fullSig() { return screenSig() + "¦" + pvSig() + "¦" + uiSig(); }

function fmtTime(ms) {
  if (ms == null || isNaN(ms)) return "";
  const s = Math.max(0, Math.round(ms / 1000));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}
// La expiración se deriva SIEMPRE del startedAt que manda el servidor, nunca de
// un temporizador local: así sobrevive a los re-render de cada segundo.
function soloExpired(r) {
  return Boolean(r && r.stage === "open" && r.startedAt && Date.now() - r.startedAt >= SOLO_MS);
}
function soloRemaining(r) {
  return Math.max(0, Math.ceil((SOLO_MS - (Date.now() - r.startedAt)) / 1000));
}
// ¿Ya se acabaron los 2 minutos de la partida individual?
function soloGameUp(st) {
  return Boolean(st && st.solo && st.solo.endsAt && Date.now() >= st.solo.endsAt);
}

function saveSession() { storageSet("mk-session", JSON.stringify(session)); }
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

// Nombre recordado: se pide una sola vez y pre-llena todos los campos de
// nombre (unirse, anfitrión que juega, camino rápido). Editable siempre.
// Si el storage está bloqueado, el nombre vive en memoria (memName) para que
// el flujo por pasos no se quede atrapado volviendo al paso 1.
let memName = "";
function savedName() { return storageGet("mk-name") || memName; }
function rememberName(n) { if (!n) return; memName = n; storageSet("mk-name", n); }

// Nota 9 (no repetición entre partidas): al terminar una partida solo, el
// servidor expone los ids jugados (playedSongIds); se guardan aquí y se
// pasan al empezar la siguiente partida solo para que el servidor los
// siembre como exclusión (no se repiten hasta agotar el resto).
function lastGameSongIds() {
  try {
    const v = JSON.parse(storageGet("mk-last-songs") || "[]");
    return Array.isArray(v) ? v.filter((n) => Number.isInteger(n)) : [];
  } catch { return []; }
}
function rememberPlayedSongs(ids) {
  if (Array.isArray(ids) && ids.length) storageSet("mk-last-songs", JSON.stringify(ids.slice(0, 2000)));
}

// Unirse por link: ?sala=XXXX en la URL abre directo la sección de grupo con
// el código ya puesto.
const SALA_PARAM = (() => {
  try {
    const q = (typeof window !== "undefined" && window.location && window.location.search) || "";
    const m = /[?&]sala=([A-Za-z0-9]+)/.exec(q);
    return m ? m[1].toUpperCase() : "";
  } catch { return ""; }
})();
if (SALA_PARAM) homeSection = "group";
function shareLink() {
  let base = "";
  try { if (typeof window !== "undefined" && window.location) base = window.location.origin + window.location.pathname; } catch { /* sin location */ }
  return base + "?sala=" + (session ? session.code : "");
}

// ---------- fetch con TIMEOUT (el atorón del 2026-12-17) ----------
// En la v4 NINGÚN fetch tenía timeout: si la red del iPhone dejaba una
// petición colgada (ni resuelve ni rechaza — pasa con el webview al
// pestañear la conexión), el envío del quiz quedaba en «Enviando…» para
// siempre (quizSending/raceSending clavados, botones muertos), y un /api/state
// colgado mataba el polling SIN banner, porque el catch jamás corría: la
// pantalla se congelaba con el servidor ya avanzado. Reproducido en el
// harness con peticiones que nunca se asientan. Desde aquí TODA petición
// pasa por fetchT: a los 5 s se aborta y el fallo fluye por los cauces
// visibles de siempre (error en el panel, banner de conexión, reintento).
const FETCH_TIMEOUT_MS = 5000;
function fetchT(url, init, timeoutMs) {
  let ctl = null;
  try { if (typeof AbortController !== "undefined") ctl = new AbortController(); } catch { ctl = null; }
  if (!ctl) return fetch(url, init); // webview sin AbortController: como antes
  const t = setTimeout(() => { try { ctl.abort(); } catch { /* ya abortado */ } }, timeoutMs || FETCH_TIMEOUT_MS);
  const done = () => clearTimeout(t);
  return fetch(url, { ...(init || {}), signal: ctl.signal }).then(
    (r) => { done(); return r; },
    (e) => { done(); throw e; }
  );
}

async function api(path, body, timeoutMs) {
  const r = await fetchT(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) }, timeoutMs);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "Error");
  return j;
}

let lastPlayerView = null; // {code, view}: última vista de jugador buena del anfitrión
let pollErrorShown = false; // el aviso de conexión del polling ya está pintado

// ---------- handshake de versión cliente/servidor (anti-caché) ----------
// La noche del 2026-12-17 el teléfono de Luis mostró a la vez audio mudo
// desde la 2ª canción, el salón viejo (el servidor SÍ tenía su récord de 9)
// y el atorón otra vez: el patrón completo de un cliente VIEJO en caché al
// que ninguna corrección del día le llegó. El servidor anuncia su versión
// en cada estado y en /api/records; si difiere de CLIENT_VERSION, este
// cliente está viejo: la app se recarga SOLA una vez a la URL con ?v=
// nuevo, anunciándolo («Actualizando a la versión nueva…»). La marca en
// storage evita el bucle infinito: si tras recargar seguimos viejos (el
// webview se aferra a su caché), no se vuelve a recargar — se deja un
// aviso persistente pidiendo cerrar la pestaña y abrir el link de nuevo.
let updateReloadTried = false;
let stickyVersionNotice = ""; // versión nueva anunciada sin recargar (anti-bucle): se repinta tras cada render
function checkServerVersion(v) {
  if (!v || typeof v !== "string") return false;
  if (v === CLIENT_VERSION) { storageSet("mk-update-to", ""); stickyVersionNotice = ""; return false; }
  if (updateReloadTried || storageGet("mk-update-to") === v) {
    stickyVersionNotice = v;
    entryError("Hay una versión nueva del juego y tu teléfono no la cargó. Cierra esta pestaña y abre el link del juego otra vez.");
    return false;
  }
  updateReloadTried = true;
  storageSet("mk-update-to", v);
  try { clearInterval(pollTimer); } catch { /* sin polling */ }
  app.innerHTML = `<h1>Music <span class="gold">King</span> 👑</h1><p class="ask">Actualizando a la versión nueva…</p><p class="version">${esc(v)}</p>`;
  setTimeout(() => {
    try { window.location.href = window.location.pathname + "?v=" + Date.now(); } catch { /* sin location */ }
  }, 700);
  return true; // actualizando: quien llamó debe NO pintar nada encima
}

async function fetchState() {
  if (!session) return;
  try {
    const role = session.role;
    const token = session.token;
    const r = await fetchT(`/api/state?code=${encodeURIComponent(session.code)}&role=${role}&token=${encodeURIComponent(token)}`);
    if (!r.ok) { // sesión inválida o sala expirada en el servidor: se aterriza
      // en el inicio con aviso, UNA sola vez y sin bucle (sin sesión ya no hay
      // polling que repinte nada).
      clearInterval(pollTimer); session = null; state = null; saveSession(); renderHome("Tu sesión expiró. Vuelve a entrar.");
      return;
    }
    state = await r.json();
    // Cliente viejo en caché: se anuncia la actualización y NO se pinta
    // nada más encima — la recarga llega en ~700 ms.
    if (checkServerVersion(state && state.serverVersion)) return;
    // Nota 9: si la partida solo terminó, se guardan sus canciones para
    // excluirlas de la siguiente partida de este jugador.
    if (state.phase === "finished" && state.mode === "solo" && state.playedSongIds) rememberPlayedSongs(state.playedSongIds);
    // Si el anfitrión también es jugador, pedimos su vista de jugador para el
    // disco. Es un EXTRA: si esta vista falla (red, 500, JSON roto) NO tumba
    // el estado principal — se conserva la última vista buena de ESTA sala y
    // la pantalla principal se pinta igual.
    if (session.role === "host" && session.playerToken) {
      const fetchPv = async () => {
        const rp = await fetchT(`/api/state?code=${encodeURIComponent(session.code)}&role=player&token=${encodeURIComponent(session.playerToken)}`);
        if (!rp.ok) throw new Error("vista de jugador no disponible");
        return rp.json();
      };
      try { state.playerView = await fetchPv(); }
      catch { try { state.playerView = await fetchPv(); } catch { /* segundo intento también caído: manda el respaldo */ } }
      if (state.playerView) lastPlayerView = { code: session.code, view: state.playerView };
      else if (lastPlayerView && lastPlayerView.code === session.code) state.playerView = lastPlayerView.view;
    }
    if (pollErrorShown) { clearEntryError(); pollErrorShown = false; }
  } catch (e) {
    // Red caída o respuesta rota a mitad del polling: no se muere en silencio
    // ni se tumba la pantalla — se avisa en el banner (si la pantalla en
    // curso lo tiene) y el siguiente tick reintenta solo.
    if (!pollErrorShown) { entryError("Se cortó la conexión. Reintentando…"); pollErrorShown = true; }
  }
  // El audio y los relojes del modo solo corren antes de pintar, pero un
  // fallo suyo JAMÁS debe impedir que la pantalla se pinte: en iOS Safari el
  // audio es el sospechoso clásico — si handleAudio lanzaba, fetchState
  // moría aquí, el render nunca corría y el botón «no hacía nada» para
  // siempre aunque la sala sí se hubiera creado.
  try { handleAudio(); } catch { /* el audio nunca bloquea la pantalla */ }
  try { checkSoloClocks(); } catch { /* los relojes tampoco */ }
  try { checkRaceClock(); } catch { /* ni el de la carrera */ }
  // render() decide: si la firma cambió se construye la pantalla nueva
  // (SIEMPRE, haya foco en un input o no — el candado de iOS); si es la
  // misma pantalla, solo se actualizan en sitio los relojes y puntos.
  try { render(); } catch { entryError("Algo falló al pintar la pantalla."); }
}

function startPolling() {
  clearInterval(pollTimer);
  lastFullSig = ""; // el primer estado tras (re)entrar siempre se construye
  lastScreenSig = "";
  fetchState();
  pollTimer = setInterval(fetchState, 1000);
}

let soloEndKey = ""; // la partida solo ya se cerró por fin del tiempo (una sola vez)

// Relojes del modo solo timed (solo actúa el cliente anfitrión):
// 1) Fin de los 2 minutos: si no hay quiz abierto, la partida se cierra de
//    inmediato; si hay quiz abierto, se espera a que el jugador confirme
//    (el servidor califica ese quiz y cierra la partida ahí mismo). Como
//    respaldo, el servidor también finaliza solo (nota 5).
// 2) Canción muerta: la ronda "open" pasó de 10 s sin que nadie apretara.
function checkSoloClocks() {
  if (!session || session.role !== "host") return;
  if (!state || state.mode !== "solo" || state.phase !== "playing" || !state.round) return;
  if (soloGameUp(state)) {
    if (state.round.stage !== "open") return; // quiz abierto: se cierra al confirmar
    const key = "end|" + state.code + "|" + state.startedAt;
    if (soloEndKey === key) return;
    soloEndKey = key;
    audio.pause();
    api("/api/closeSong", { code: session.code, token: session.token }).then(() => fetchState()).catch(() => { if (soloEndKey === key) soloEndKey = ""; });
    return;
  }
  checkSoloTimeout();
}

// Modo solo: si la ronda "open" ya pasó de 10 s y nadie apretó el disco, la
// canción muere. Solo el cliente anfitrión la cierra, y una sola vez por ronda
// (la guarda vive fuera del DOM: sobrevive a los re-render).
function checkSoloTimeout() {
  if (!session || session.role !== "host") return;
  if (!state || state.mode !== "solo" || state.phase !== "playing" || !state.round) return;
  const r = state.round;
  if (!soloExpired(r)) return;
  const key = state.code + "|" + r.startedAt;
  if (soloCloseKey === key) return;
  soloCloseKey = key;
  audio.pause();
  // Si el cierre se pierde (red, aborto), la guarda se SUELTA: al siguiente
  // tick se reintenta. Antes la guarda quedaba consumida y, si el servidor
  // nunca recibió el cierre, la ronda quedaba abierta para siempre.
  api("/api/closeSong", { code: session.code, token: session.token }).then(() => fetchState()).catch(() => { if (soloCloseKey === key) soloCloseKey = ""; });
}

// Reloj de la carrera (Maratón grupal): cada pregunta vive 10 s; si quien
// tiene el turno no respondió, SU cliente reporta el timeout UNA vez por
// pregunta y el turno pasa sin avance. El servidor también expira la
// pregunta al leer el estado (expireRaceQuestionIfNeeded): si ya avanzó,
// este reporte llega viejo y se ignora (startedAt no coincide). Solo
// reporta el cliente de quien tiene el turno (jugador, o el anfitrión
// cuando el turno es suyo en la pantalla principal).
function checkRaceClock() {
  if (!session || !state || state.mode !== "race") return;
  if (state.phase !== "playing" || !state.round || state.round.stage !== "open") return;
  if (!state.race || state.race.stage !== "question") return;
  const r = state.round;
  if (!soloExpired(r)) return;
  const token = session.role === "player" ? session.token : session.playerToken;
  if (!token) return;
  // Solo reporta quien tiene el turno: el answerer de la pregunta.
  const myId = session.role === "player" ? (state.me && state.me.id) : (state.playerView && state.playerView.me && state.playerView.me.id);
  if (myId == null || r.answererId !== myId) return;
  const key = state.code + "|r|" + r.startedAt;
  if (raceTimeoutKey === key) return;
  raceTimeoutKey = key;
  audio.pause();
  api("/api/answer", { code: session.code, token, timeout: true, startedAt: r.startedAt }).then(() => fetchState()).catch(() => { if (raceTimeoutKey === key) raceTimeoutKey = ""; });
}

// ---------- audio (solo suena en la pantalla principal) ----------
// Salud del audio: el indicador de "sonando" es HONESTO — solo se afirma
// cuando el elemento está reproduciendo de verdad (eventos playing/timeupdate
// recientes). Si play() es rechazado por el navegador, el stream se atasca o
// el archivo falla, la pantalla muestra «⚠️ No se oye» con los botones
// «▶️ Tocar para escuchar» y «⏭️ Saltar canción» (ver challengeHtml).
let audioHealth = { key: "", phase: "idle", since: 0, progressAt: 0 }; // phase: idle|pending|ok|bad
let helpKey = ""; // ronda para la que se pidió la ayuda de audio (letra/foto)
// HTML actualmente dentro de las cajitas de audio (#audio-status y
// #help-audio): tickUpdate solo las reescribe si el texto cambia de verdad.
let audioStatusCache = "";
let helpAudioCache = "";

function trackPlay(key) {
  audioHealth = { key, phase: "pending", since: Date.now(), progressAt: 0 };
  let p = null;
  try { p = audio.play(); } catch { audioHealth.phase = "bad"; tickUpdate(); return; }
  if (p && typeof p.catch === "function") {
    p.catch(() => {
      if (audioHealth.key === key) { audioHealth.phase = "bad"; tickUpdate(); }
    });
  }
}
audio.addEventListener("playing", () => {
  if (audioHealth.phase !== "idle") { audioHealth.phase = "ok"; audioHealth.progressAt = Date.now(); }
});
audio.addEventListener("timeupdate", () => {
  if (!audio.paused && audioHealth.phase !== "idle") { audioHealth.phase = "ok"; audioHealth.progressAt = Date.now(); }
});
audio.addEventListener("error", () => {
  if (audioHealth.key) { audioHealth.phase = "bad"; tickUpdate(); }
});
function audioReallyPlaying() {
  return audioHealth.phase === "ok" && !audio.paused && Date.now() - audioHealth.progressAt < 3000;
}
function audioBroken() {
  if (audioHealth.phase === "bad") return true;
  if (audioHealth.phase === "pending" && Date.now() - audioHealth.since >= 2000) return true; // no arrancó en ~2 s
  if (audioHealth.phase === "ok" && !audio.paused && Date.now() - audioHealth.progressAt >= 3000) return true; // corriente atascada
  return false;
}
// Botones del aviso de audio (solo existen en la vista del anfitrión).
function wireAudioButtons() {
  const play = document.getElementById("btn-audio-play");
  if (play) play.onclick = () => {
    if (state && state.round && state.round.category !== "escucha") { playHelp(); tickUpdate(); return; }
    audioHealth.phase = "pending"; audioHealth.since = Date.now();
    const p = audio.play();
    if (p && typeof p.catch === "function") p.catch(() => { audioHealth.phase = "bad"; tickUpdate(); });
    tickUpdate();
  };
  const skip = document.getElementById("btn-audio-skip");
  if (skip) skip.onclick = async () => {
    // Salto por falla técnica: el servidor no castiga (ni puntos ni racha;
    // en la carrera la pregunta se repone, sin avance ni pérdida de turno).
    try {
      if (state && state.mode === "race" && state.round) {
        // Solo puede saltarla quien tiene el turno (en la pantalla
        // principal, el anfitrión-jugador con su token de jugador); si el
        // turno es de otro, el salto no es suyo y no se intenta.
        const token = session.playerToken;
        const epv = hostPv(state);
        if (token && epv && epv.me && state.round.answererId === epv.me.id) {
          await api("/api/answer", { code: session.code, token, techSkip: true, startedAt: state.round.startedAt });
        }
      } else {
        await api("/api/closeSong", { code: session.code, token: session.token, techSkip: true });
      }
      fetchState();
    }
    catch (e) { alert(e.message); }
  };
}

// Identidad de audio de la ronda: ÚNICA por ronda/pregunta. La v4 componía
// la clave con el songNumber de duelo/solo — pero en el viejo Quiz Maratón
// room.solo era null y la clave quedaba IDÉNTICA para todas las preguntas
// de Escucha (código|categoría|stage): la 2ª pregunta de Escucha nunca
// recibía src ni play() y el silencio era determinista en cualquier
// navegador (probado con el mock grabador: pregunta 4 y 7, cero
// asignaciones de src). El startedAt de la ronda — que el servidor cambia
// en CADA ronda/pregunta — hace la identidad inconfundible; se conserva
// el resto de la firma (en la carrera entra su nº de pregunta).
function roundAudioKey(r) {
  return state.code + "|" + (r.startedAt || "") + "|" + (state.duel ? state.duel.songNumber : "") + "|" + (state.solo ? state.solo.songNumber : "") + "|" + (state.race ? state.race.questionNumber : "") + "|" + r.category + "|" + JSON.stringify(state.duel && state.duel.duelPoints) + "|" + r.stage;
}
// Arranque COMPLETO de la ronda: src nuevo + load() + play(), aunque la
// firma «pareciera» la misma. La v4 asignaba el src y llamaba play() sin
// load(): en iOS Safari ese play() llegaba desde un tick de polling (sin
// gesto vigente — la 1ª canción suena porque viene pegada al toque de
// «¡A jugar!») y moría rechazado desde la 2ª Escucha (probado con el mock
// en modo iOS estricto: canciones 4 y 7, play rechazado, cero load()).
function startRoundAudio(r, key) {
  currentSongKey = key;
  audio.src = r.previewUrl;
  if (typeof audio.load === "function") { try { audio.load(); } catch { /* sin load: play lo intenta */ } }
  trackPlay(key);
}

function handleAudio() {
  if (!session || session.role !== "host" || !state || !state.round) { audio.pause(); audioHealth.phase = "idle"; return; }
  const r = state.round;
  const key = roundAudioKey(r);
  if (r.category === "escucha" && r.stage === "open" && r.previewUrl) {
    if ((state.mode === "solo" || state.mode === "race") && soloExpired(r)) {
      audio.pause(); // el reto de escucha dura máximo 10 s, aunque el preview dure 30
    } else if (currentSongKey !== key) {
      startRoundAudio(r, key);
    }
  } else if (r.stage === "answer") {
    audio.pause(); // el buzz pausa la música
  } else if (r.category !== "escucha") {
    if (!helpPlaying) audio.pause();
  }
}
// Recuperación por gesto: si el navegador bloqueó el play() automático de
// la ronda vigente (iOS sin gesto reciente), el SIGUIENTE toque del
// jugador — donde sea: el disco, una opción, un botón — reintenta el
// arranque completo de ESA ronda, porque el toque SÍ trae el gesto que
// iOS exige. Idempotente: si ya está sonando de verdad, no toca nada. No
// revive rondas que no deben sonar (buzz/answer, reto expirado, letra/foto
// sin ayuda) y respeta el indicador honesto: si ni con gesto arranca, la
// salud queda en «bad» y el aviso «⚠️ No se oye» sigue mandando.
function ensureRoundAudio() {
  try {
    if (!session || session.role !== "host" || !state || !state.round) return;
    const r = state.round;
    if (r.category !== "escucha" || r.stage !== "open" || !r.previewUrl) return;
    if ((state.mode === "solo" || state.mode === "race") && soloExpired(r)) return;
    const key = roundAudioKey(r);
    if (currentSongKey !== key || !audioReallyPlaying()) startRoundAudio(r, key);
  } catch { /* el audio nunca bloquea la pantalla ni el toque */ }
}

// ---------- puntero: ni reconstruir bajo el dedo, ni audio sin gesto ----------
// pointerDownNow cumple dos cosas:
// 1) render() NO reconstruye #app mientras un dedo está apoyado: si el nodo
//    tocado se reemplaza entre el pointerdown y el click, iOS DESCARTA el
//    click y el toque se pierde (la otra cara del atorón). La reconstrucción
//    se aplaza unos ms al soltar; el estado sigue en el servidor y el
//    siguiente tick la pinta igual.
// 2) Al bajar el dedo se reintenta el audio de la ronda (ensureRoundAudio):
//    el gesto vigente es justo lo que iOS pide para dejar sonar.
let pointerDownNow = false;
let pointerDownSince = 0; // cuándo bajó el dedo: el aplazamiento tiene TOPE (ver render)
let renderDeferred = false;
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("pointerdown", () => { pointerDownNow = true; pointerDownSince = Date.now(); ensureRoundAudio(); }, true);
  document.addEventListener("pointerup", () => { pointerDownNow = false; }, true);
  document.addEventListener("pointercancel", () => { pointerDownNow = false; }, true);
}
// Si el pointerup se pierde (soltar fuera de la ventana, un diálogo del
// sistema, cambiar de pestaña), la bandera no puede quedar pegada: al
// perder el foco la ventana se suelta el «dedo» fantasma.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("blur", () => { pointerDownNow = false; });
}
function playHelp() {
  if (state && state.round && state.round.previewUrl) {
    helpPlaying = true;
    helpKey = "help|" + state.code + "|" + state.round.startedAt;
    audio.src = state.round.previewUrl;
    if (typeof audio.load === "function") { try { audio.load(); } catch { /* sin load */ } }
    trackPlay(helpKey);
    setTimeout(() => { helpPlaying = false; }, 31000);
  }
}

// ---------- vistas ----------

// Preservación de inputs: TODOS los render reconstruyen el innerHTML, y eso
// borraba lo que el usuario estaba escribiendo (su nombre se perdió al entrar
// el render de los récords en el inicio, al cambiar de modo en el lobby, etc.).
// Antes de cada render se capturan los valores de todos los inputs visibles
// (por id), cuál tiene el foco y su selección; después del render se restaura
// todo. Aplica a inicio, unirse, lobby con polling y cualquier otra pantalla.
function captureInputs() {
  const data = {};
  app.querySelectorAll("input").forEach((el) => { if (el.id) data[el.id] = el.value; });
  const ae = document.activeElement;
  const snap = { data, focusId: null, sel: null };
  if (ae && ae.tagName === "INPUT" && ae.id) {
    snap.focusId = ae.id;
    if (typeof ae.selectionStart === "number") snap.sel = [ae.selectionStart, ae.selectionEnd];
  }
  return snap;
}
function restoreInputs(snap) {
  if (!snap) return;
  for (const id of Object.keys(snap.data)) {
    const el = document.getElementById(id);
    if (el && el.value !== snap.data[id]) el.value = snap.data[id];
  }
  if (snap.focusId) {
    const el = document.getElementById(snap.focusId);
    if (el && document.activeElement !== el) {
      el.focus();
      if (snap.sel) { try { el.setSelectionRange(snap.sel[0], snap.sel[1]); } catch (e) { /* sin selección */ } }
    }
  }
}

// ---------- inicio por pasos (Luis, 2026-12-16) ----------
// El nombre va POR PASOS y cada pantalla lleva lo mínimo («así se confunde
// menos»): Paso 1 — solo «¿Cómo te llamas?», el campo y «Continuar», nada
// más. Paso 2 — la línea discreta «Juegas como <nombre> · cambiar», los 3
// botones de modo y los récords abajo.
// Nota 6 (Luis, misma noche): el paso 1 va SIEMPRE primero al abrir sin
// sesión activa, AUNQUE ya haya nombre guardado (pre-llenado y editable):
// con el salto directo a modos era «como si el paso no existiera». Por eso
// nameStep arranca en true; «Continuar» lo baja y «cambiar» lo vuelve a
// subir. Única excepción: aterrizar con un aviso (msg, p. ej. «Tu sesión
// expiró») muestra el paso 2 con el aviso pintado, como siempre.
let nameStep = true;
function renderHome(msg) {
  clearGradeFlash(); // al salir al inicio no queda ningún flash de calificación colgado
  quickPrevia = false;
  const snap = captureInputs();
  if ((!savedName() || nameStep) && !msg) {
    // ----- Paso 1: el nombre, y nada más que el nombre -----
    app.innerHTML = `
    <h1>Music <span class="gold">King</span> 👑</h1>
    ${entrySlotHtml()}
    <p class="ask">¿Cómo te llamas?</p>
    <input id="home-name" class="name" maxlength="24" autocomplete="off">
    <button class="green big-btn" id="btn-name-continue">Continuar</button>`;
    const input = document.getElementById("home-name");
    if (input) {
      input.value = savedName();
      input.oninput = () => { input.className = "name"; clearEntryError(); };
      try { input.focus(); } catch { /* sin foco */ }
    }
    document.getElementById("btn-name-continue").onclick = () => {
      const inp = document.getElementById("home-name");
      const name = (inp ? inp.value : "").trim();
      if (!name) {
        // Nombre vacío: banner en pantalla + campo resaltado y enfocado.
        // JAMÁS alert() (en el navegador de Luis ni se veía: el toque
        // parecía muerto) y jamás un toque sin respuesta.
        entryError("Escribe tu nombre para continuar.");
        if (inp) {
          if (!/field-error/.test(inp.className || "")) inp.className = ((inp.className || "") + " field-error").trim();
          try { inp.focus(); } catch { /* sin foco */ }
        }
        return;
      }
      rememberName(name);
      nameStep = false;
      blurActiveInput();
      renderHome();
    };
    wireEntryRetry();
  } else {
    // ----- Paso 2: los modos -----
    app.innerHTML = `
    <h1>Music <span class="gold">King</span> 👑</h1>
    ${msg ? `<div class="announce">${esc(msg)}</div>` : ""}
    ${entrySlotHtml()}
    <p class="who">Juegas como <b>${esc(savedName())}</b> · <button class="linkish" id="btn-change-name">cambiar</button></p>
    <button class="big-btn" id="btn-quick-solo">🎮 Jugar solo</button>
    <button class="big-btn secondary" id="btn-group">👥 Jugar en grupo</button>
    <button class="big-btn secondary" id="btn-judge-toggle">⚖️ Soy el juez</button>
    <div id="home-group" class="${homeSection === "group" ? "" : "hidden"}">
      <div class="card">
        <h2>Crear una sala</h2>
        <button id="btn-create">Crear sala</button>
      </div>
      <div class="card">
        <h2>Entrar como jugador</h2>
        <label>Código de la sala</label>
        <input id="join-code" maxlength="5" autocomplete="off">
        <label>Tu nombre</label>
        <input id="join-name" class="name" maxlength="24" autocomplete="off">
        <button id="btn-join" class="green">Entrar a jugar</button>
      </div>
    </div>
    <div id="home-judge" class="${homeSection === "judge" ? "" : "hidden"}">
      <div class="card">
        <h2>Entrar como juez</h2>
        <label>Código de la sala</label>
        <input id="judge-room" maxlength="5" autocomplete="off">
        <label>Código de juez</label>
        <input id="judge-code" maxlength="5" autocomplete="off">
        <button id="btn-judge" class="purple">Soy el juez</button>
      </div>
    </div>
    <div class="card" id="records-card">
      <h2>🏆 Récords — Individual</h2>
      <p>Cargando…</p>
    </div>
    <p class="version">${CLIENT_VERSION}</p>`;
    // Pre-llenado: el código que traiga el link (?sala=XXXX) y el nombre
    // recordado. restoreInputs (al final) deja ganar a lo que el usuario ya
    // hubiera escrito en un render anterior.
    const jc0 = document.getElementById("join-code");
    if (jc0 && SALA_PARAM) jc0.value = SALA_PARAM;
    const jn0 = document.getElementById("join-name");
    if (jn0) jn0.value = savedName();
    document.getElementById("btn-change-name").onclick = () => { nameStep = true; renderHome(); };
    document.getElementById("btn-quick-solo").onclick = () => {
      const n = savedName();
      if (n) startQuickSolo(n);
      else { nameStep = true; renderHome(); } // red de seguridad: sin nombre, al paso 1
    };
    document.getElementById("btn-group").onclick = () => { homeSection = homeSection === "group" ? null : "group"; renderHome(); };
    document.getElementById("btn-judge-toggle").onclick = () => { homeSection = homeSection === "judge" ? null : "judge"; renderHome(); };
    document.getElementById("btn-create").onclick = async () => {
      try {
        const out = await api("/api/create", {});
        session = { role: "host", code: out.code, token: out.hostToken };
        saveSession(); startPolling();
      } catch (e) { alert(e.message); }
    };
    document.getElementById("btn-join").onclick = async () => {
      const code = document.getElementById("join-code").value.trim();
      const name = document.getElementById("join-name").value.trim();
      if (!code || !name) return alert("Escribe el código de la sala y tu nombre");
      try {
        const out = await api("/api/join", { code, name });
        rememberName(name);
        blurActiveInput();
        session = { role: "player", code: out.code, token: out.token, name };
        saveSession(); startPolling();
      } catch (e) { alert(e.message); }
    };
    document.getElementById("btn-judge").onclick = async () => {
      const code = document.getElementById("judge-room").value.trim();
      const jc = document.getElementById("judge-code").value.trim();
      if (!code || !jc) return alert("Escribe el código de la sala y el código de juez");
      try {
        const out = await api("/api/judgeJoin", { code, judgeCode: jc });
        session = { role: "judge", code: out.code, token: out.judgeToken };
        saveSession(); startPolling();
      } catch (e) { alert(e.message); }
    };
    wireEntryRetry();
    loadRecords();
  }
  restoreInputs(snap);
  lastFullSig = fullSig(); // el inicio ya quedó construido con esta firma
  lastScreenSig = screenSig();
  scrollToTop(); // el inicio también abre hasta arriba (v7)
}

// ---------- entrada sin fallos silenciosos ----------
// Regla (2026-12-16): NINGÚN paso del flujo de entrada puede fallar en
// silencio. El botón cuenta su progreso en su propio texto, cualquier error
// o validación se pinta como banner rojo EN PANTALLA (nada de alert() en
// este flujo — en el navegador de Luis el alert ni se veía y el toque
// parecía muerto — y nada de catch vacío), y si la cadena tarda más de 6 s
// el banner ofrece «Reintentar»: limpia la sesión local y recarga la página
// con un parámetro anti-caché nuevo.
const ENTRY_SLOW_MS = 6000;
let entryWatchdog = null;

function entrySlotHtml() {
  return `<div id="entry-error" class="hidden"><div class="announce"><span id="entry-error-msg"></span><button id="btn-entry-retry" class="hidden">Reintentar</button></div></div>`;
}
function entryError(msg, slow) {
  const slot = document.getElementById("entry-error");
  if (!slot) return; // la pantalla en curso no tiene banner: nada que pintar
  slot.className = "";
  const m = document.getElementById("entry-error-msg");
  if (m) m.textContent = msg;
  const b = document.getElementById("btn-entry-retry");
  if (b) b.className = slow ? "" : "hidden";
}
function clearEntryError() {
  const slot = document.getElementById("entry-error");
  if (slot) slot.className = "hidden";
}
function wireEntryRetry() {
  const b = document.getElementById("btn-entry-retry");
  if (b) b.onclick = () => {
    disarmEntryWatchdog();
    clearInterval(pollTimer);
    session = null; saveSession();
    try { window.location.href = window.location.pathname + "?v=" + Date.now(); } catch { /* sin location */ }
  };
}
function entryProgress(btn, label) { if (btn) { btn.disabled = true; btn.textContent = label; } }
function entryDone(btn, label) { if (btn) { btn.disabled = false; btn.textContent = label; } }
function armEntryWatchdog(btn, label) {
  disarmEntryWatchdog();
  entryWatchdog = setTimeout(() => {
    entryError("Esto está tardando demasiado. Revisa tu conexión y reintenta.", true);
    entryDone(btn, label);
  }, ENTRY_SLOW_MS);
}
function disarmEntryWatchdog() { if (entryWatchdog) { clearTimeout(entryWatchdog); entryWatchdog = null; } }
// Mensaje de error legible venga lo que venga en el catch.
function errMsg(e) { return e && e.message ? e.message : "error inesperado"; }

// ---------- camino rápido Individual ----------
// Crea la sala en cadena: crear → anotar al anfitrión como jugador → modo
// solo. Con el nombre ya conocido (paso 1) se aterriza en la pantalla previa
// de un botón. onStep avisa en qué paso va, para el progreso del botón.
async function createSoloRoom(name, onStep) {
  // La cadena de entrada usa un timeout LARGO (30 s): su guardia visible es
  // el watchdog de 6 s («Esto está tardando demasiado» + Reintentar), que
  // debe ganar siempre al aborto de transporte; los 30 s son solo el
  // respaldo para que ni esta cadena quede colgada para siempre.
  if (onStep) onStep("create");
  const out = await api("/api/create", {}, 30000);
  session = { role: "host", code: out.code, token: out.hostToken, name };
  if (onStep) onStep("join");
  const joined = await api("/api/hostJoin", { code: out.code, hostToken: out.hostToken, name }, 30000);
  session.playerToken = joined.token;
  session.playerId = joined.playerId; // la síntesis de la vista efectiva (arreglo A) encuentra el «me» por id
  saveSession();
  if (onStep) onStep("mode");
  await api("/api/setMode", { code: out.code, hostToken: out.hostToken, mode: "solo" }, 30000);
}
async function startQuickSolo(name) {
  const btn = document.getElementById("btn-quick-solo");
  clearEntryError();
  entryProgress(btn, "Creando tu sala…");
  armEntryWatchdog(btn, "🎮 Jugar solo");
  try {
    await createSoloRoom(name, (step) => {
      if (step === "join") entryProgress(btn, "Anotándote…");
      if (step === "mode") entryProgress(btn, "Preparando…");
    });
    disarmEntryWatchdog();
    clearEntryError();
    quickPrevia = true;
    state = null;
    startPolling();
  } catch (e) {
    disarmEntryWatchdog();
    // Cadena rota a mitad: se descarta la media sesión (la sala huérfana
    // expira sola en el servidor) y el error queda pintado, con el botón
    // listo para otro toque. Nada de entrar a medias ni de callar.
    session = null; saveSession();
    entryError("No se pudo entrar: " + errMsg(e));
    entryDone(btn, "🎮 Jugar solo");
  }
}
// Pantalla previa: quién juega y el arranque del Individual — UN solo
// botón grande (minimalista): «⏱️ 2 minutos», la partida contra el reloj.
// El «🏃 Maratón» individual se quitó en la v10 por orden de Luis («Quita
// esa opción en individual»): el Maratón ahora es la carrera grupal con
// tablero y dado, y se elige al crear sala de grupo. Al empezar se pasan
// los ids de la partida inmediata anterior para no repetir canciones
// (nota 9).
function renderPrevia() {
  const name = (session && session.name) || savedName();
  app.innerHTML = `
    <h1>Music <span class="gold">King</span> 👑</h1>
    <p class="sub">🎮 Individual</p>
    ${entrySlotHtml()}
    <div class="card center">
      <p class="instr">Juegas como <b>${esc(name)}</b></p>
      <p class="ask">¿Qué quieres jugar?</p>
      <button class="green big-btn" id="btn-quick-start">⏱️ 2 minutos</button>
    </div>
    <p class="center"><button class="linkish" id="btn-quick-leave">Salir</button></p>`;
  const startPreviaGame = async (btnId, label) => {
    const btn = document.getElementById(btnId);
    clearEntryError();
    entryProgress(btn, "Preparando…");
    armEntryWatchdog(btn, label);
    try {
      await api("/api/start", { code: session.code, hostToken: session.token, excludeIds: lastGameSongIds() }, 30000);
      disarmEntryWatchdog();
      clearEntryError();
      quickPrevia = false;
      fetchState();
    } catch (e) {
      disarmEntryWatchdog();
      entryError("No se pudo empezar: " + errMsg(e));
      entryDone(btn, label);
    }
  };
  document.getElementById("btn-quick-start").onclick = () => startPreviaGame("btn-quick-start", "⏱️ 2 minutos");
  document.getElementById("btn-quick-leave").onclick = () => { quickPrevia = false; session = null; saveSession(); clearInterval(pollTimer); audio.pause(); renderHome(); };
  wireEntryRetry();
}

// Salón de récords del modo solo (global, vive en el servidor). Se pide al
// pintar la pantalla de modos Y la de fin de partida. La v4 capturaba el
// nodo ANTES del await y escribía la respuesta en él: si la pantalla se
// reconstruía mientras el fetch volaba (pasaba al navegar entre pasos), la
// respuesta caía en un nodo desprendido y la tarjeta visible se quedaba en
// «Cargando…» o con el salón viejo para siempre — así vio Luis el 6 cuando
// el servidor ya tenía su 9 (probado en el harness). Ahora el nodo se
// RE-LEE al escribir y una guarda de secuencia descarta respuestas viejas.
let recordsSeq = 0;
async function loadRecords() {
  if (!document.getElementById("records-card")) return;
  const seq = ++recordsSeq;
  const empty = `<h2>🏆 Récords — Individual</h2><p>Sé el primero en implantar un récord.</p>`;
  const write = (html) => {
    if (seq !== recordsSeq) return; // llegó una respuesta vieja: manda la última pedida
    const el = document.getElementById("records-card"); // re-leer: la pantalla pudo reconstruirse
    if (el) el.innerHTML = html;
  };
  try {
    const r = await fetchT("/api/records");
    if (!r.ok) throw new Error("records");
    const rec = await r.json();
    checkServerVersion(rec && rec.serverVersion);
    // La línea de maratón ya NO se despliega (v10): el Maratón individual
    // desapareció y su récord (mostMarathon) queda guardado en el salón,
    // sin uso ni despliegue. Desde la v11 cada categoría muestra su TOP 3
    // por jugador (posición, marca y nombre, renglones compactos); si un
    // servidor viejo no trajera las listas, se cae al campeón de siempre.
    const rowsFor = (list, single) => (Array.isArray(list) && list.length ? list.slice(0, 3) : (single ? [single] : []));
    const streakRows = rowsFor(rec.topStreak, rec.bestStreak);
    const correctRows = rowsFor(rec.topCorrect, rec.mostCorrect);
    if (!streakRows.length && !correctRows.length) { write(empty); return; }
    const cat = (label, rows) => rows.length
      ? `<p>${label}:</p>` + rows.map((e, i) => `<p>${i + 1}. <b>${e.value}</b> — ${esc(e.name)}</p>`).join("")
      : `<p>${label}: todavía nadie</p>`;
    write(`<h2>🏆 Récords — Individual</h2>` +
      cat("🔥 Racha más larga de aciertos seguidos", streakRows) +
      cat("🎯 Más aciertos en una partida", correctRows));
  } catch { write(empty); }
}

function standingsTable(st, mode) {
  if (!st || !st.length) return "<p>Todavía no entra nadie.</p>";
  const badge = (s) => s === "king" ? '<span class="badge king">👑 En la silla</span>' : s === "challenger" ? '<span class="badge challenger">Retador</span>' : s === "bench" ? '<span class="badge">En la cola</span>' : "";
  // En modo solo NO hay meta de 20 puntos (son 2 minutos contra el reloj, o
  // el maratón de 3 vidas): la columna «Faltan» y la barra hacia 20 no se
  // muestran, serían texto viejo.
  const soloMode = mode === "solo";
  return `<table><tr><th>#</th><th>Jugador</th><th>Pts</th>${soloMode ? "" : "<th>Faltan</th>"}<th></th></tr>` +
    st.map((p, i) => `<tr${i === 0 ? ' class="leader"' : ""}><td>${p.place}</td><td>${esc(p.name)} ${badge(p.status)}</td><td><b>${p.points}</b></td>${soloMode ? "" : `<td>${p.toWin}</td>`}<td><div class="bar"><div style="width:${Math.max(0, Math.min(100, p.points * 5))}%"></div></div></td></tr>`).join("") +
    "</table>";
}

// Estado HONESTO del audio en la pantalla principal: «Sonando» solo si el
// elemento está reproduciendo de verdad; si no arrancó en ~2 s, falló o se
// atascó: aviso «⚠️ No se oye» con tocar-para-escuchar y saltar (sin castigo).
// En el teléfono del jugador la ronda de Escucha solo avisa dónde suena.
function audioStatusHtml(isHost) {
  if (!isHost) return `<p class="instr">🔊 Suena en la pantalla principal</p>`;
  if (audioReallyPlaying()) return `<p class="instr">🔊 Sonando</p>`;
  if (audioBroken()) return `<div class="announce">⚠️ No se oye</div><button id="btn-audio-play">▶️ Tocar para escuchar</button><button class="secondary" id="btn-audio-skip">⏭️ Saltar canción</button>`;
  return `<p class="instr">🎧 Cargando…</p>`;
}

// Ayuda de audio de Letra/Foto (en modo solo NO hay: rompería el reto de los
// 10 s). Si la ayuda se pidió y no sonó, aviso honesto con reintento al toque.
// Vive en su cajita #help-audio para que tickUpdate la refresque en sitio.
function helpAudioHtml() {
  if (!state || !state.round) return "";
  const r = state.round;
  if (helpKey === "help|" + state.code + "|" + r.startedAt && audioBroken()) {
    return `<div class="announce">⚠️ No se oye</div><button id="btn-audio-play">▶️ Tocar para escuchar</button>`;
  }
  return `<button class="secondary" onclick="playHelp()">▶️ Escuchar la canción</button>`;
}

function challengeHtml(r, isHost) {
  if (!r) return "";
  // «solo» aquí = reto cronometrado de 10 s con expiración propia: la
  // partida individual Y la pregunta del turno en la carrera (v10) — en
  // ambas el cuerpo del reto se oculta al vencer los 10 s y NO hay botón
  // de ayuda de audio (rompería el reto).
  const solo = Boolean(state && (state.mode === "solo" || state.mode === "race"));
  const expired = solo && soloExpired(r);
  let inner = `<div class="cat">${r.category === "escucha" ? "🎵 ESCUCHA" : r.category === "letra" ? "✍️ LETRA" : "📸 FOTO"}</div>`;
  if (solo && r.stage === "open") {
    inner += `<p class="instr" id="exposure-wrap">${expired ? "⏰" : `⏱️ <b id="exposure-num">${soloRemaining(r)}</b>`}</p>`;
  }
  // El cuerpo del reto vive en #challenge-body: al cumplirse los 10 s,
  // tickUpdate lo oculta y lo vacía EN SITIO (sin reconstruir la pantalla)
  // hasta que el anfitrión cierra la canción muerta y llega la siguiente.
  inner += `<div id="challenge-body"${expired ? ' class="hidden"' : ""}>`;
  if (!expired) {
    if (r.category === "escucha") {
      if (r.stage === "open") {
        const ah = audioStatusHtml(isHost);
        audioStatusCache = ah;
        inner += `<div id="audio-status">${ah}</div>`;
      }
    } else {
      if (r.category === "letra") inner += `<div class="lyric">“${esc(r.lyric)}”</div>`;
      if (r.category === "foto") inner += `<img class="photo" src="${esc(r.photo)}" alt="Foto del artista">`;
      if (isHost && r.stage === "open" && !solo) {
        const hh = helpAudioHtml();
        helpAudioCache = hh;
        inner += `<div id="help-audio">${hh}</div>`;
      }
    }
  }
  if (r.stage === "answer") inner += `<p class="instr">🎤 ${esc(r.answererName || "")}</p>`;
  if (r.stage === "rival") inner += `<p class="instr">😏 ¡Robo del rival!</p>`;
  if (r.stage === "bench") inner += `<p class="instr">🪑 ¡Robo de la banca!</p>`;
  if (r.stage === "done" && r.answers) inner += `<div class="answers">Era <b>${esc(r.answers.title)}</b> — ${esc(r.answers.artist)}</div>`;
  inner += `</div>`;
  // Al responder (stage answer) el reto se miniaturiza: manda el quiz y
  // la pila completa debe caber en UNA pantalla de teléfono (v7).
  return `<div class="card${r.stage === "answer" ? " challenge-mini" : ""}">${inner}</div>`;
}

function partButtons() {
  const labels = { title: "🎵 Título", artist: "🎤 Artista" };
  return `<div class="part-btns">` + ["title", "artist"].map((p) =>
    `<button class="part-btn ${confirmParts[p] ? "on" : ""}" data-part="${p}">${labels[p]}: ${confirmParts[p] ? "ACERTÓ +1" : "no"}</button>`).join("") + `</div>`;
}
function wirePartButtons(onConfirm) {
  app.querySelectorAll(".part-btn").forEach((b) => {
    b.onclick = () => { const p = b.dataset.part; confirmParts[p] = !confirmParts[p]; render(); };
  });
  const c = document.getElementById("btn-confirm");
  if (c) c.onclick = onConfirm;
}
function resetConfirmIfNeeded(key) {
  if (confirmKey !== key) { confirmKey = key; confirmParts = { title: false, artist: false }; }
}

function canBuzz(pv) {
  if (!pv || !pv.round || pv.phase !== "playing" || !pv.me) return false;
  const r = pv.round, me = pv.me;
  if (pv.mode === "solo") {
    // Solo se puede apretar DENTRO de los 10 s de exposición y de los 2 minutos.
    return r.stage === "open" && !soloExpired(r) && !soloGameUp(pv);
  }
  if (r.stage === "open") return me.status === "king" || me.status === "challenger";
  if (pv.mode === "nojudge") return false;
  if (r.stage === "rival") return (me.status === "king" || me.status === "challenger") && r.answererId !== me.id;
  if (r.stage === "bench") return me.status === "bench";
  return false;
}

// ---------- HUD fijo de la pantalla de juego (nota 2, precisión de Luis) ----------
// «El contador general debe estar siempre en la pantalla del lado superior
// derecho. Los puntos que llevas en la pantalla baja izquierda.» Dos
// pastillas FIJAS (position: fixed, pointer-events: none para no estorbar
// ningún toque), visibles siempre — también con el quiz abierto y aunque
// la página tuviera scroll: arriba a la derecha el contador general del
// modo (timed: el reloj de los 2:00; carrera: mi casilla de 30) y
// abajo a la izquierda los puntos propios (carrera: de quién es el turno).
// tickUpdate los actualiza EN SITIO, sin reconstruir la pantalla.
function hudTexts(pv) {
  if (!pv) return null;
  if (pv.mode === "solo") {
    if (pv.solo && pv.solo.endsAt) {
      return { clock: "⏱️ " + fmtTime(Math.max(0, pv.solo.endsAt - Date.now())), points: pv.me ? `⭐ ${pv.me.points} pts` : "" };
    }
    return null;
  }
  // Carrera / Maratón grupal (v10): arriba a la derecha, MI casilla de la
  // meta de 30; abajo a la izquierda, de quién es el turno (o mi avance si
  // el turno es mío, que ya va arriba: ahí va el dado en juego).
  if (pv.mode === "race") {
    const race = pv.race;
    if (!race) return null;
    const mine = pv.me ? (race.positions || []).find((p) => p.id === pv.me.id) : null;
    const myPos = mine ? mine.position : 0;
    const turnTxt = race.turnId && pv.me && race.turnId === pv.me.id ? "🎲 ¡Tu turno!" : `🎲 Turno de ${race.turnName || "…"}`;
    return { clock: `🏃 ${myPos}/${race.goal}`, points: turnTxt };
  }
  // Duelos (v7): el HUD de las esquinas también manda aquí — arriba a la
  // derecha el marcador de la batalla y el nº de canción; abajo a la
  // izquierda los puntos propios. La vista de jugador ya NO lleva en flujo
  // ni la línea de batalla, ni el número gigante, ni la tabla: solo el
  // reto, el disco (y el quiz al responder) y este HUD.
  if (pv.mode === "judge" || pv.mode === "nojudge") {
    const d = pv.duel;
    if (!d) return null;
    const kw = (d.songsWon && d.songsWon[pv.kingId]) || 0;
    const cw = (d.songsWon && d.songsWon[pv.challengerId]) || 0;
    return { clock: `⚔️ ${kw} — ${cw} · 🎵 ${d.songNumber}`, points: pv.me ? `⭐ ${pv.me.points} pts` : "" };
  }
  return null;
}
function hudHtml(pv) {
  const t = hudTexts(pv);
  if (!t) return "";
  return `<div class="hud hud-tr" id="hud-clock">${t.clock}</div><div class="hud hud-bl" id="hud-points">${t.points}</div>`;
}

// ---------- buzz verde/rojo y pausa «Continuar» (duelos, v7) ----------
// Al registrarse un buzz en un duelo, el ganador se pinta VERDE y los
// demás ROJO — sostenido mientras la ronda se resuelve (responde el
// verde; califica el juez o confirma el rival; robos incluidos) y
// durante la PAUSA final: en «done» la ronda NO avanza sola, la abre el
// «Continuar» del jugador verde. Salvaguarda anti-atoro: el anfitrión y
// el juez traen su propio «Continuar» (y su closeSong de siempre).
function buzzState(pv) {
  if (!pv || pv.mode === "solo" || pv.phase !== "playing" || !pv.round || !pv.me) return null;
  const r = pv.round;
  if (r.firstBuzzerId == null || r.stage === "open") return null;
  return r.firstBuzzerId === pv.me.id ? "win" : "lose";
}
function buzzHtml(pv) {
  const bs = buzzState(pv);
  if (!bs) return "";
  let name = "";
  if (bs === "lose") {
    const s = (pv.standings || []).find((p) => p.id === pv.round.firstBuzzerId);
    name = s ? s.name : (pv.round.answererName || "");
  }
  const banner = bs === "win"
    ? `<div class="buzz-banner buzz-win">🟢 ¡Ganaste el buzz! Responde tú.</div>`
    : `<div class="buzz-banner buzz-lose">🔴 ${esc(name)} ganó el buzz</div>`;
  return `<div class="buzz-glow buzz-${bs}"></div>` + banner;
}
function continueBtnHtml() {
  return `<button class="green" id="btn-continue">Continuar →</button>`;
}
function wireContinue(token) {
  const b = document.getElementById("btn-continue");
  if (b) b.onclick = async () => { try { await api("/api/continueRound", { code: session.code, token }); fetchState(); } catch (e) { alert(e.message); } };
}

function discHtml(pv) {
  const me = pv.me;
  const enabled = canBuzz(pv);
  const cls = me.status === "king" ? "gold" : me.status === "challenger" ? "green" : "";
  const bs = buzzState(pv);
  const buzzCls = bs ? "buzz-" + bs : "";
  const spinning = pv.round && pv.round.stage === "open" ? "spinning" : "";
  // Con el quiz abierto (stage answer) el disco se encoge a miniatura: la
  // pantalla de juego debe caber en UNA pantalla de teléfono sin subir ni
  // bajar (nota 2) y el panel de preguntas manda.
  const mini = pv.round && pv.round.stage === "answer" ? "mini" : "";
  const expiredSolo = pv.mode === "solo" && pv.round && (soloExpired(pv.round) || soloGameUp(pv));
  // La nota ⏰ existe siempre (oculta si no expiró): tickUpdate la muestra en
  // sitio al cumplirse los 10 s, sin reconstruir la pantalla ni recrear el disco.
  return `<div class="disc-wrap"><button class="disc ${cls} ${spinning} ${mini} ${buzzCls}" id="disc" ${enabled ? "" : "disabled"}><span class="label">${esc(me.name)}</span></button></div><p class="instr${expiredSolo ? "" : " hidden"}" id="disc-expired-note">⏰</p>`;
}

// Panel de opción múltiple del modo solo timed: llega solo a quien apretó
// el disco. Muestra SOLO la(s) pregunta(s) de la categoría (Escucha: título
// y artista; Letra: título; Foto: artista) — el servidor solo manda las
// opciones de esas partes. Las elecciones viven en quizChoices (fuera del
// DOM) para sobrevivir al render. El panel lleva id="quiz-panel": al
// aparecer tras el buzz, la pantalla baja sola hasta él (nota 2).
function quizPanelHtml(pv) {
  if (!pv || pv.mode !== "solo" || !pv.round || !pv.round.options || pv.round.stage !== "answer" || !pv.me || pv.round.answererId !== pv.me.id) return "";
  const key = "q" + pv.round.startedAt;
  if (quizKey !== key) { quizKey = key; quizChoices = {}; quizError = ""; }
  const labels = { title: "🎵 Título", artist: "🎤 Artista" };
  const parts = ["title", "artist"].filter((p) => Array.isArray(pv.round.options[p]));
  let html = `<div class="card" id="quiz-panel">`;
  for (const part of parts) {
    html += `<p class="quiz-label">${labels[part]}</p><div class="part-btns">` + pv.round.options[part].map((o) =>
      `<button class="part-btn opt ${quizChoices[part] === o ? "on" : ""}" data-part="${part}" data-opt="${esc(o)}">${esc(o)}</button>`).join("") + `</div>`;
  }
  if (quizError) html += `<div class="announce">${esc(quizError)}</div>`;
  const ready = parts.length > 0 && parts.every((p) => quizChoices[p]);
  html += `<button class="green" id="btn-quiz-confirm" ${ready && !quizSending ? "" : "disabled"}>${quizSending ? "Enviando…" : "Confirmar"}</button></div>`;
  return html;
}
function wireQuiz(token) {
  app.querySelectorAll(".opt").forEach((b) => {
    b.onclick = () => { quizChoices[b.dataset.part] = b.dataset.opt; quizError = ""; render(); };
  });
  const qc = document.getElementById("btn-quiz-confirm");
  if (qc) qc.onclick = async () => {
    // Nota 3: el avance tras contestar no puede depender de un envío frágil
    // que falle en silencio. Mientras envía, el botón se deshabilita (nada
    // de doble envío); si el envío falla, el error se pinta EN EL PANEL,
    // las elecciones se conservan y basta tocar Confirmar otra vez. (El
    // servidor, cuando el confirm sí llega, cierra la ronda y abre la
    // siguiente en la misma operación.)
    if (quizSending) return;
    quizSending = true;
    quizError = "";
    render();
    try {
      const res = await api("/api/confirm", { code: session.code, token, choices: quizChoices });
      quizSending = false;
      // Marcado instantáneo (v8): con el detalle que devuelve el servidor
      // se pinta el flash de calificación SOBRE la ronda que ya avanzó.
      showSoloFlash(res);
      render(); // el botón se rehabilita YA, sin esperar al siguiente estado
      fetchState();
    } catch (e) {
      quizSending = false;
      quizError = "No se pudo enviar tu respuesta (" + errMsg(e) + "). Sigue marcada: toca Confirmar otra vez.";
      render();
    }
  };
}

// ---------- marcado instantáneo de la calificación (v8) ----------
// Nota de Luis jugando la v7: «Cada vez que sea un acertado debería de
// salir algo también cuando es erróneo… que te marque si le atinaste o
// no… algo rápido». Al confirmar (solo timed) o al responder (carrera),
// el servidor devuelve el detalle de la calificación y el cliente pinta
// un FLASH grande y breve (~1.4 s): el quiz recién respondido con cada
// opción elegida marcada ✓ verde o ✗ roja y la correcta resaltada, bajo
// un «✅ ¡Correcto!» con los puntos o un «❌» con «Era: …».
// El flash vive en una capa FIJA fuera de #app (#grade-flash, con
// pointer-events: none): no reconstruye la pantalla, no empuja contenido,
// no crea scroll (regla de la v7) y NO bloquea ningún toque — la
// siguiente ronda ya está abierta debajo, con su disco funcionando, y si
// el servidor avanzó durante el flash el disco responde en cuanto el
// flash se va (y durante, porque los toques lo atraviesan). Su pintado
// no pasa por la firma de pantalla: sobrevive a las reconstrucciones.
const GRADE_FLASH_MS = 1400; // «algo rápido»: ni pausa larga ni freno al ritmo
let gradeFlash = null; // { html, until }
let gradeFlashTimer = null;
function gradeFlashEl() {
  let el = null;
  try { el = document.getElementById("grade-flash"); } catch { el = null; }
  if (!el) {
    // Respaldo: si el cascarón no trajo la capa (caché vieja del index),
    // se crea al vuelo y se cuelga del body.
    try {
      el = document.createElement("div");
      el.id = "grade-flash";
      if (document.body && typeof document.body.appendChild === "function") document.body.appendChild(el);
    } catch { el = null; }
  }
  return el;
}
function paintGradeFlash() {
  const el = gradeFlashEl();
  if (!el) return;
  const html = gradeFlash ? gradeFlash.html : "";
  if (el.innerHTML !== html) el.innerHTML = html;
}
function showGradeFlash(html) {
  gradeFlash = { html, until: Date.now() + GRADE_FLASH_MS };
  paintGradeFlash();
  if (gradeFlashTimer) clearTimeout(gradeFlashTimer);
  gradeFlashTimer = setTimeout(() => { gradeFlashTimer = null; gradeFlash = null; paintGradeFlash(); }, GRADE_FLASH_MS + 40);
}
function clearGradeFlash() {
  if (!gradeFlash && !gradeFlashTimer) return; // nada que limpiar: ni se toca el DOM
  gradeFlash = null;
  if (gradeFlashTimer) { clearTimeout(gradeFlashTimer); gradeFlashTimer = null; }
  paintGradeFlash();
}
// Las 4 opciones de una parte, pintadas con el resultado: la elegida con
// ✓ si era la correcta (verde) o ✗ si no (roja); la correcta no elegida
// resaltada en verde; el resto, atenuado.
function gfOptsHtml(options, chosen, correct) {
  return (options || []).map((o) => {
    let cls = "gf-opt dim", mark = "";
    if (o === chosen && o === correct) { cls = "gf-opt ok"; mark = " ✓"; }
    else if (o === chosen) { cls = "gf-opt bad"; mark = " ✗"; }
    else if (o === correct) { cls = "gf-opt era"; mark = " ✓"; }
    return `<span class="${cls}">${esc(o)}${mark}</span>`;
  }).join("");
}
const GF_PART_LABELS = { title: "🎵 Título", artist: "🎤 Artista" };
// Flash del solo timed, desde el detalle del /api/confirm (results +
// options que devuelve el servidor; sin detalle — servidor viejo — no se
// pinta nada: jamás se inventa una calificación en el cliente).
function showSoloFlash(res) {
  if (!res || !res.results) return;
  const parts = ["title", "artist"].filter((p) => res.results[p]);
  if (!parts.length) return;
  const scored = typeof res.scored === "number" ? res.scored : parts.filter((p) => res.results[p].ok).length;
  let head, headCls, sub;
  if (scored >= parts.length) { head = "✅ ¡Correcto!"; headCls = "ok"; sub = `+${scored} punto${scored === 1 ? "" : "s"}`; }
  else if (scored > 0) { head = "✅ ¡A medias!"; headCls = "ok"; sub = `+${scored} punto${scored === 1 ? "" : "s"}`; }
  else { head = "❌ ¡No era!"; headCls = "bad"; sub = "−1 punto"; }
  let body = "";
  for (const p of parts) {
    const r = res.results[p];
    body += `<p class="gf-label">${GF_PART_LABELS[p] || p}</p><div class="gf-opts">${gfOptsHtml(res.options && res.options[p], r.chosen, r.correct)}</div>`;
    if (!r.ok) body += `<p class="gf-era">Era: <b>${esc(r.correct)}</b></p>`;
  }
  showGradeFlash(`<div class="gf-card"><div class="gf-head ${headCls}">${head}</div><div class="gf-sub">${sub}</div>${body}</div>`);
}
// Flash de la carrera: una sola pregunta — la opción tocada, la correcta
// que devuelve el servidor en correctAnswer y las 4 opciones en pantalla;
// al acertar, el avance es el dado que salió (lo trae la respuesta).
function showRaceFlash(res, chosen, options) {
  if (!res || typeof res.correct !== "boolean") return;
  const correct = typeof res.correctAnswer === "string" ? res.correctAnswer : (res.correct ? chosen : null);
  const head = res.correct ? "✅ ¡Correcto!" : "❌ ¡No era!";
  const sub = res.correct ? `Avanza <b>${res.dice || ""}</b> casilla${res.dice === 1 ? "" : "s"} 🎉` : `Era: <b>${esc(correct || "")}</b>`;
  showGradeFlash(`<div class="gf-card"><div class="gf-head ${res.correct ? "ok" : "bad"}">${head}</div><div class="gf-sub">${sub}</div><div class="gf-opts">${gfOptsHtml(options, chosen, correct)}</div></div>`);
}

// ---------- Maratón grupal: carrera con tablero y dado (cliente, v10) ----------
// Turnos rotativos en orden de entrada. En su turno, el jugador toca el
// dado digital 🎲 (el número 1–6 lo genera el SERVIDOR) y enseguida le
// cae UNA pregunta suelta formato quiz: el material lo pinta
// challengeHtml (el audio suena en la pantalla principal) y las 4
// opciones van SOLO en su teléfono. Los demás ven «respondiendo…» sin
// respuestas. Si acierta, su ficha avanza las casillas del dado; si
// falla o se le acaba el tiempo, se queda. Meta: casilla 30.
const RACE_COLORS = ["#31bfff", "#ff5d8f", "#ffd23f", "#3ddc84", "#b388ff", "#ff8a5c", "#4dd0e1", "#f48fb1"];
function raceColor(pv, id) {
  const idx = pv && pv.race && pv.race.positions ? pv.race.positions.findIndex((p) => p.id === id) : -1;
  return RACE_COLORS[(idx < 0 ? 0 : idx) % RACE_COLORS.length];
}
// Tira compacta de posiciones para los TELÉFONOS: una línea por jugador
// (ficha de color + nombre + casilla), el del turno marcado. Cabe en la
// pantalla única sin scroll (regla v7): es una tira, no el tablero.
function raceStripHtml(pv) {
  if (!pv || !pv.race) return "";
  const sorted = [...pv.race.positions].sort((a, b) => b.position - a.position);
  return `<div class="race-strip">` + sorted.map((p) =>
    `<span class="race-chip${pv.race.turnId === p.id ? " turn" : ""}"><span class="race-dot" style="background:${raceColor(pv, p.id)}"></span>${esc(p.name)} · <b>${p.position}</b>/${pv.race.goal}</span>`).join("") + `</div>`;
}
// Tablero COMPLETO de 30 casillas para la pantalla principal: cada
// casilla con las fichas (inicial de color) de quienes van en ella.
function raceBoardHtml(st) {
  if (!st || !st.race) return "";
  const cells = [];
  for (let n = 1; n <= st.race.goal; n++) {
    const here = st.race.positions.filter((p) => p.position === n);
    cells.push(`<div class="race-cell${n === st.race.goal ? " goal" : ""}"><span class="race-cell-num">${n}</span>${here.map((p) => `<span class="race-token" style="background:${raceColor(st, p.id)}" title="${esc(p.name)}">${esc((p.name || "?").slice(0, 1).toUpperCase())}</span>`).join("")}</div>`);
  }
  const atStart = st.race.positions.filter((p) => p.position === 0);
  const start = `<div class="race-cell start"><span class="race-cell-num">Salida</span>${atStart.map((p) => `<span class="race-token" style="background:${raceColor(st, p.id)}" title="${esc(p.name)}">${esc((p.name || "?").slice(0, 1).toUpperCase())}</span>`).join("")}</div>`;
  return `<div class="card"><h2>🏃 Tablero — meta: casilla ${st.race.goal}</h2><div class="race-board">${start}${cells.join("")}</div></div>`;
}
// Zona del turno en la vista de un jugador (o del anfitrión-jugador vía
// su vista efectiva): el dado si el turno es suyo y toca tirar; la
// pregunta si ya tiró; el aviso de espera si el turno es de otro.
function raceTurnHtml(pv) {
  if (!pv || pv.mode !== "race" || !pv.race || pv.phase !== "playing") return "";
  const race = pv.race;
  const myTurn = Boolean(pv.me) && race.turnId === pv.me.id;
  if (race.stage === "dice") {
    if (myTurn) {
      return `<div class="card center turn-card"><p class="instr">🎲 ¡Tu turno, ${esc(pv.me.name)}!</p><button class="dice-btn${raceRolling ? " rolling" : ""}" id="btn-dice" ${raceRolling ? "disabled" : ""}>🎲</button><p class="instr">Toca el dado: si aciertas la pregunta, avanzas lo que salga.</p></div>`;
    }
    return `<div class="card center turn-card"><p class="instr">🎲 Turno de <b>${esc(race.turnName || "")}</b> — esperando su tirada…</p></div>`;
  }
  // stage "question": la pregunta viva la pinta challengeHtml y su panel
  // de opciones (racePanelHtml) solo llega a quien tiene el turno.
  if (!myTurn) {
    return `<div class="card center turn-card"><p class="instr">🎲 ${esc(race.turnName || "")} sacó un <b>${race.dice}</b> y está respondiendo…</p></div>`;
  }
  return `<div class="card center turn-card"><p class="instr">🎲 Sacaste un <b>${race.dice}</b>: responde bien y avanzas ${race.dice} casilla${race.dice === 1 ? "" : "s"}.</p></div>`;
}
// Panel de opciones de la pregunta del turno: SOLO lo trae la vista de
// quien responde (el servidor no manda las opciones a nadie más).
function racePanelHtml(pv) {
  if (!pv || pv.mode !== "race" || !pv.round || !pv.round.options || pv.round.stage !== "open" || !pv.me) return "";
  const part = pv.round.ask;
  const opts = (part && pv.round.options[part]) || [];
  if (!opts.length) return "";
  const label = part === "artist" ? "🎤 ¿Quién la canta?" : "🎵 ¿Cómo se llama la canción?";
  let html = `<div class="card" id="m-panel"><p class="quiz-label">${label}</p><div class="part-btns">` +
    opts.map((o) => `<button class="part-btn m-opt" data-opt="${esc(o)}" ${raceSending ? "disabled" : ""}>${esc(o)}</button>`).join("") + `</div>`;
  if (raceError) html += `<div class="announce">${esc(raceError)}</div>`;
  html += `</div>`;
  return html;
}
function wireRace(token) {
  const dice = document.getElementById("btn-dice");
  if (dice) dice.onclick = async () => {
    if (raceRolling) return;
    // Animación de giro LOCAL mientras el servidor genera el número: el
    // valor que manda es el de la respuesta (y el del estado que sigue).
    raceRolling = true;
    render();
    try {
      await api("/api/rollDice", { code: session.code, token });
    } catch (e) {
      raceError = "No se pudo tirar el dado (" + errMsg(e) + "). Tócalo otra vez.";
    }
    raceRolling = false;
    render();
    fetchState();
  };
  app.querySelectorAll(".m-opt").forEach((b) => {
    b.onclick = async () => {
      if (raceSending) return;
      // Para el flash de calificación (v8): la opción tocada y las 4 que
      // había en pantalla se capturan ANTES de enviar — al volver la
      // respuesta, el turno ya avanzó en el servidor.
      const chosen = b.dataset.opt;
      const allOpts = [...app.querySelectorAll(".m-opt")].map((x) => x.dataset.opt);
      raceSending = true;
      raceError = "";
      render();
      try {
        const res = await api("/api/answer", { code: session.code, token, choice: chosen, startedAt: state && state.round ? state.round.startedAt : undefined });
        raceSending = false;
        // Un reporte ignorado (pregunta vieja) no pinta flash: no calificó nada.
        if (res && !res.ignored) showRaceFlash(res, chosen, allOpts);
        render(); // las opciones se rehabilitan YA, sin esperar al siguiente estado
        fetchState();
      } catch (e) {
        raceSending = false;
        raceError = "No se pudo enviar (" + errMsg(e) + "). Toca tu respuesta otra vez.";
        render();
      }
    };
  });
}
// Pantalla final de la carrera: el ganador en grande y las posiciones
// finales en orden (la meta es la casilla 30; quien la pasó, ganó).
function raceFinalHtml(st) {
  const race = st.race;
  const sorted = race ? [...race.positions].sort((a, b) => b.position - a.position) : [];
  const rows = sorted.map((p, i) => `<p class="instr">${i === 0 ? "🏆" : "·"} <b>${esc(p.name)}</b> — casilla <b>${p.position}</b></p>`).join("");
  return `<div class="card center"><h2>🏆 ¡${esc(st.winner || "")} ganó el Maratón!</h2>${rows}<p class="version">${CLIENT_VERSION}</p></div>`;
}

// Pantalla final del modo solo: se acabaron los 2 minutos. Marcador:
// respuestas correctas X de Y intentadas (por pregunta) y puntos.
function newRecordsHtml(st) {
  if (!st.newRecords || !st.newRecords.length) return "";
  let items = "";
  for (const r of st.newRecords) {
    if (r.type === "streak") items += r.rank > 0
      ? `<p>🔥 ¡Entraste al Top 3 de racha (#${r.rank + 1}) con <b>${r.value}</b> aciertos seguidos!</p>`
      : `<p>🔥 ¡Nuevo récord de racha: <b>${r.value}</b> aciertos seguidos!</p>`;
    if (r.type === "game" && r.mostCorrect != null) items += r.rank > 0
      ? `<p>🎯 ¡Entraste al Top 3 de aciertos (#${r.rank + 1}) con <b>${r.mostCorrect}</b> en una partida!</p>`
      : `<p>🎯 ¡Nuevo récord de aciertos en una partida: <b>${r.mostCorrect}</b>!</p>`;
  }
  return items ? `<div class="card center"><h2>🏆 ¡Implantaste un récord!</h2>${items}</div>` : "";
}
// Corona chistosa de la pantalla final (feature aprobada por Luis,
// 2026-12-17): según los ACIERTOS propios de la partida de 2 minutos.
// La escalera es exacta, con sus frases; los bordes los prueba la suite.
function soloCrown(correct) {
  const n = typeof correct === "number" ? correct : 0;
  if (n <= 0) return { emoji: "🎤", title: "Apenas Daddy Yankee", line: "Sabes que la música existe… y ya." };
  if (n <= 3) return { emoji: "🚕", title: "Oyente de radio de taxi", line: "Reconoces solo las que suenan en todos lados." };
  if (n <= 6) return { emoji: "🎧", title: "DJ de fiesta familiar", line: "Armas la pachanga, pero con lo seguro." };
  if (n <= 9) return { emoji: "🎸", title: "Rockstar de karaoke", line: "La gente sí te pasa el micrófono." };
  if (n <= 12) return { emoji: "🎼", title: "Musicólogo de barrio", line: "Te sabes hasta los lados B." };
  return { emoji: "👑", title: "Beethoven conocedor", line: "Conoces música que ni necesitas oír." };
}
function finishedSoloHtml(st) {
  const res = st.soloResult || [];
  const mine = st.me ? res.find((x) => x.id === st.me.id) : null;
  let lines = "";
  if (res.length <= 1) {
    const m = mine || res[0];
    if (m) lines = `<p class="instr">✅ <b>${m.correct}</b> de <b>${m.attempted}</b> correctas</p><p class="instr">⭐ <b>${m.points}</b> puntos</p>`;
  } else {
    lines = res.map((m) => `<p class="instr">${esc(m.name)}: ✅ <b>${m.correct}</b> de <b>${m.attempted}</b> · ⭐ <b>${m.points}</b></p>`).join("");
  }
  const title = "⏰ ¡Tiempo!";
  // La corona va junto al resultado, en grande: en la vista de jugador el
  // resultado propio sale de st.me; en la combinada (anfitrión), del «me»
  // de la vista efectiva; con un solo jugador no hay ambigüedad posible.
  let crownFor = mine;
  if (!crownFor && res.length === 1) crownFor = res[0];
  if (!crownFor && session && session.role === "host") {
    const epv = hostPv(st);
    if (epv && epv.me) crownFor = res.find((x) => x.id === epv.me.id) || null;
  }
  const crown = crownFor ? soloCrown(crownFor.correct) : null;
  const crownHtml = crown ? `<div class="card center crown"><div class="crown-emoji">${crown.emoji}</div><div class="crown-title">${esc(crown.title)}</div><p class="instr">${esc(crown.line)}</p></div>` : "";
  // La final también trae el salón (renderNow lo refresca con loadRecords
  // al pintarla) y el sello de versión: si el teléfono trae un cliente
  // viejo, el sello lo delata en la pantalla donde Luis mira sus récords.
  return `<div class="card center"><h2>${title}</h2>${lines}</div>` + crownHtml + newRecordsHtml(st) +
    `<div class="card" id="records-card"><h2>🏆 Récords — Individual</h2><p>Cargando…</p></div>` +
    `<p class="version">${CLIENT_VERSION}</p>`;
}

// Marcador de batalla (mejor de 5) para pantalla principal y juez.
function battleLineHtml(st) {
  const d = st.duel;
  if (!d) return "";
  const kw = (d.songsWon && d.songsWon[st.kingId]) || 0;
  const cw = (d.songsWon && d.songsWon[st.challengerId]) || 0;
  return `<p class="center">⚔️ ${esc(d.kingName || "")} <b>${kw} — ${cw}</b> ${esc(d.challengerName || "")} · Canción ${d.songNumber}${d.songNumber <= 5 ? " de 5" : ""}${d.tiebreak ? " · ⚡ DESEMPATE" : ""}</p>`;
}

function renderPlayer() {
  const pv = state;
  const me = pv.me;
  let html = `<h1>Music <span class="gold">King</span> 👑</h1>`;
  html += entrySlotHtml();
  if (pv.phase === "playing") html += hudHtml(pv);
  if (pv.phase === "playing") html += buzzHtml(pv);
  if (pv.announcement) html += `<div class="announce">${esc(pv.announcement)}</div>`;
  // El número GIGANTE de puntos solo vive fuera de la partida (lobby/fin):
  // durante el juego los puntos van en el HUD fijo de la esquina (v7) —
  // en flujo aparecían TRES veces (gigante + tabla + HUD) y la pila se
  // salía de la pantalla del teléfono.
  // En la carrera no hay puntos: la posición ES el marcador (la final la
  // pinta raceFinalHtml y durante el juego manda el HUD y la tira).
  if (pv.phase !== "playing" && pv.mode !== "race") html += `<div class="mypoints"><div class="num" id="my-points-num">${me.points}</div><div class="lbl" id="my-points-lbl">${pv.mode === "solo" ? "puntos" : `puntos · Te faltan ${me.toWin} para ganar`}</div></div>`;
  if (pv.phase === "lobby") {
    html += `<div class="card center"><h2>Ya estás dentro ✅</h2><p>La partida la empieza el anfitrión desde la pantalla principal.</p><p>Jugadores en la sala: <b>${pv.playerCount}</b></p>${pv.mode === "race" ? `<p>🏃 Esta sala es un <b>Maratón</b>: carrera a la casilla 30 con dado y preguntas.</p>` : ""}</div>`;
  } else if (pv.phase === "finished") {
    html += pv.mode === "solo" ? finishedSoloHtml(pv) : pv.mode === "race" ? raceFinalHtml(pv) : `<div class="card center"><h2>🏆 Ganó ${esc(pv.winner || "")}</h2><p class="version">${CLIENT_VERSION}</p></div>`;
    html += `<div class="card center"><button class="secondary" id="btn-leave">Salir</button></div>`;
  } else if (pv.mode === "race") {
    // Carrera: la tira compacta de posiciones, la zona del turno (dado o
    // «respondiendo…») y, con la pregunta viva, su material y — solo en
    // el teléfono de quien responde — las 4 opciones.
    html += raceStripHtml(pv);
    html += raceTurnHtml(pv);
    if (pv.round) html += challengeHtml(pv.round, false);
    html += racePanelHtml(pv);
  } else {
    // Durante la partida, lo esencial y en grande: el reto, el disco y el
    // quiz. El reloj de los 2 minutos y la línea de batalla viven en el
    // HUD fijo de las esquinas (v7): en flujo duplicaban y empujaban el
    // disco fuera de la pantalla del teléfono.
    html += challengeHtml(pv.round, false);
    html += discHtml(pv);
    html += quizPanelHtml(pv);
  }
  // Panel de confirmación (modo sin juez): el otro duelista confirma.
  if (pv.round && pv.round.confirmAnswers && pv.round.stage === "answer") {
    resetConfirmIfNeeded("cf" + pv.round.category + JSON.stringify(pv.duel.duelPoints) + pv.round.answererId);
    const a = pv.round.confirmAnswers;
    html += `<div class="card" id="confirm-panel"><h2>Confirma la respuesta de ${esc(pv.round.answererName || "")}</h2>`;
    if (!answersRevealed || revealKey !== confirmKey) {
      html += `<button class="purple" id="btn-reveal">Ver la respuesta correcta</button>`;
    } else {
      html += `<div class="answers">Es <b>${esc(a.title)}</b> — ${esc(a.artist)}</div>
        <p>Marca lo que SÍ acertó de viva voz:</p>${partButtons()}
        <button class="green" id="btn-confirm">Listo → cerrar canción</button>`;
    }
    html += `</div>`;
  }
  // Pausa de duelos (v7): la ronda ya se resolvió («done») y NO avanza
  // sola — el jugador verde (quien ganó el buzz) la abre con «Continuar».
  if (pv.phase === "playing" && pv.mode !== "solo" && pv.round && pv.round.stage === "done" && pv.me && pv.round.firstBuzzerId === pv.me.id) {
    html += `<div class="card center">${continueBtnHtml()}</div>`;
  }
  if (pv.phase !== "playing" && pv.mode !== "race") html += `<div class="card"><h2>Tabla de puntos</h2>${standingsTable(pv.standings, pv.mode)}</div>`;
  if (pv.phase !== "finished") html += `<p class="center"><button class="linkish" id="btn-leave">Salir</button></p>`;
  app.innerHTML = html;
  const leave = document.getElementById("btn-leave");
  if (leave) leave.onclick = () => { session = null; saveSession(); clearInterval(pollTimer); renderHome(); };
  const disc = document.getElementById("disc");
  if (disc) disc.onclick = async () => { try { await api("/api/buzz", { code: session.code, token: session.token }); fetchState(); } catch (e) { alert(e.message); } };
  wireQuiz(session.token);
  wireRace(session.token);
  wireContinue(session.token);
  wireAudioButtons();
  const rev = document.getElementById("btn-reveal");
  if (rev) rev.onclick = () => { answersRevealed = true; revealKey = confirmKey; render(); };
  if (answersRevealed && revealKey === confirmKey) {
    wirePartButtons(async () => {
      try { await api("/api/confirm", { code: session.code, token: session.token, parts: confirmParts }); answersRevealed = false; fetchState(); }
      catch (e) { alert(e.message); }
    });
  }
}

function renderJudge() {
  const st = state;
  let html = `<h1>Music <span class="gold">King</span> 👑</h1><p class="sub">Vista del juez ⚖️ · Sala ${esc(st.code)}</p>`;
  html += entrySlotHtml();
  if (st.announcement) html += `<div class="announce">${esc(st.announcement)}</div>`;
  if (st.mode === "race") {
    // La carrera NO lleva juez (v10): la máquina califica las preguntas.
    // Esta vista solo mira — el tablero y, al final, el resultado — y ni
    // siquiera el rol juez recibe las respuestas en este modo.
    if (st.phase === "lobby") html += `<div class="card center"><h2>Sala en espera</h2><p>Jugadores: <b>${st.playerCount}</b>. El anfitrión empieza la partida.</p></div>`;
    else if (st.phase === "finished") html += raceFinalHtml(st);
    else { html += raceBoardHtml(st); if (st.round) html += challengeHtml(st.round, false); }
    html += `<p class="center"><button class="linkish" id="btn-leave">Salir</button></p>`;
    app.innerHTML = html;
    const leaveRace = document.getElementById("btn-leave");
    if (leaveRace) leaveRace.onclick = () => { session = null; saveSession(); clearInterval(pollTimer); renderHome(); };
    return;
  }
  if (st.phase === "lobby") html += `<div class="card center"><h2>Sala en espera</h2><p>Jugadores: <b>${st.playerCount}</b>. El anfitrión empieza la partida.</p></div>`;
  else if (st.phase === "finished") html += `<div class="card center"><h2>🏆 Ganó ${esc(st.winner || "")}</h2><p class="version">${CLIENT_VERSION}</p></div><div class="card center"><button class="secondary" id="btn-leave">Salir</button></div>`;
  else {
    html += battleLineHtml(st);
    html += challengeHtml(st.round, false);
    const r = st.round;
    if (r && r.answers) {
      const key = "j" + r.category + JSON.stringify(st.duel.duelPoints) + (r.answererId || "");
      if (revealKey !== key && r.stage !== "answer") { /* se mantiene oculto hasta revelar */ }
      html += `<div class="card"><h2>Respuestas correctas</h2>`;
      if (!answersRevealed || revealKey !== key) html += `<button class="purple" id="btn-reveal">Revelar respuestas</button>`;
      else html += `<div class="answers"><b>${esc(r.answers.title)}</b><br>${esc(r.answers.artist)}</div>`;
      html += `</div>`;
      const rev = () => { const b = document.getElementById("btn-reveal"); if (b) b.onclick = () => { answersRevealed = true; revealKey = key; render(); }; };
      setTimeout(rev, 0);
      if (r.stage === "answer") {
        resetConfirmIfNeeded(key + "cf");
        html += `<div class="card"><h2>¿Qué acertó ${esc(r.answererName || "")}?</h2>
          ${answersRevealed && revealKey === key ? partButtons() + `<button class="green" id="btn-confirm">Confirmar calificación</button>` : "<p>Primero revela las respuestas.</p>"}</div>`;
      }
      if (r.stage === "rival" || r.stage === "bench" || r.stage === "done") {
        html += `<div class="card center"><button class="secondary" id="btn-close">Cerrar canción y seguir →</button></div>`;
      }
      // Pausa de duelos (v7): con la ronda resuelta, el juez también trae
      // su «Continuar» equivalente (salvaguarda anti-atoro del verde).
      if (r.stage === "done") {
        html += `<div class="card center">${continueBtnHtml()}</div>`;
      }
    }
  }
  html += `<div class="card"><h2>Tabla de puntos</h2>${standingsTable(st.standings, st.mode)}</div>`;
  if (st.phase !== "finished") html += `<p class="center"><button class="linkish" id="btn-leave">Salir</button></p>`;
  app.innerHTML = html;
  const leave = document.getElementById("btn-leave");
  if (leave) leave.onclick = () => { session = null; saveSession(); clearInterval(pollTimer); renderHome(); };
  const close = document.getElementById("btn-close");
  if (close) close.onclick = async () => { try { await api("/api/closeSong", { code: session.code, token: session.token }); answersRevealed = false; fetchState(); } catch (e) { alert(e.message); } };
  wireContinue(session.token);
  if (state.round && state.round.stage === "answer" && answersRevealed) {
    wirePartButtons(async () => {
      try { await api("/api/confirm", { code: session.code, token: session.token, parts: confirmParts }); answersRevealed = false; fetchState(); }
      catch (e) { alert(e.message); }
    });
  }
}

// ---------- vista de jugador EFECTIVA del anfitrión (arreglo A, v20261217-6) ----------
// En la vista combinada (anfitrión que también juega en la misma pantalla),
// el disco, el quiz y el HUD se pintan desde state.playerView, que llega
// por un fetch EXTRA después del estado principal. Si ese fetch falla en
// el tick que construye la pantalla —o la vista llega VIEJA, de la ronda
// anterior— la sección del jugador desaparecía (o quedaba el quiz de la
// ronda pasada) y el jugador perdía su único control: «desaparece el
// botón y deja de haber juego» (Luis, 2026-12-17). Regla nueva: la vista
// efectiva es la real SI es de ESTA ronda; si no, se SINTETIZA desde el
// propio estado del anfitrión, que describe la misma ronda en curso (él
// ES el jugador en el solo): la ronda sale del estado principal y el «me»
// de la tabla de puntos. La síntesis no trae las opciones del quiz (eso
// sería hacer trampa: solo viven en la vista real), así que el panel de
// preguntas espera a la vista real — que al llegar dispara la
// reconstrucción vía pvSig — pero el DISCO jamás desaparece con una ronda
// abierta, y el HUD tampoco.
function hostPv(st) {
  if (!st) return null;
  const pv = st.playerView;
  const pvStale = Boolean(pv && pv.round && st.round && pv.round.startedAt !== st.round.startedAt);
  if (pv && pv.me && !pvStale) return pv;
  let me = null;
  const standings = st.standings || [];
  if (session && session.playerId != null) me = standings.find((p) => p.id === session.playerId) || null;
  if (!me && lastPlayerView && lastPlayerView.code === st.code && lastPlayerView.view && lastPlayerView.view.me) {
    const lm = lastPlayerView.view.me;
    me = standings.find((p) => p.id === lm.id) || { id: lm.id, name: lm.name, points: lm.points, toWin: lm.toWin, status: lm.status };
  }
  if (!me && pv && pv.me) me = pv.me;
  if (!me && session && session.name) me = standings.find((p) => p.name === session.name) || null;
  if (!me) return pvStale ? null : pv || null;
  return {
    code: st.code, phase: st.phase, mode: st.mode, variant: st.variant,
    announcement: st.announcement, playerCount: st.playerCount, winner: st.winner,
    standings: st.standings, solo: st.solo, race: st.race, duel: st.duel,
    round: st.round,
    me: { id: me.id, name: me.name, points: me.points, toWin: me.toWin, status: me.status },
    _synth: true,
  };
}

function renderHost() {
  const st = state;
  const epv = hostPv(st); // vista de jugador efectiva: real o sintetizada (arreglo A)
  // Cabecera en partida (v7): UNA línea chica con la sala. La cabecera
  // grande (título + código en letras enormes + código de juez) empujaba
  // el reto fuera de la primera pantalla del teléfono; completa solo
  // fuera de la partida, donde sí hace falta (lobby y final).
  let html = st.phase === "playing"
    ? `<p class="room-line">Sala ${esc(st.code)} · Pantalla principal</p>`
    : `<h1>Music <span class="gold">King</span> 👑</h1><p class="sub">Pantalla principal · Sala</p><div class="code">${esc(st.code)}</div><p class="center judge-line">Código de juez: <span class="code small">${esc(st.judgeCode || "")}</span></p>`;
  html += entrySlotHtml();
  if (st.phase === "playing" && epv) html += hudHtml(epv);
  if (st.announcement) html += `<div class="announce">${esc(st.announcement)}</div>`;
  if (st.phase === "lobby") {
    const minPlayers = st.mode === "solo" ? 1 : 2;
    const missing = Math.max(0, minPlayers - st.playerCount);
    html += `<div class="card"><h2>¿Quiénes juegan?</h2>
      <ol class="steps"><li>Cada jugador entra desde su celular con el código <b>${esc(st.code)}</b> y su nombre.</li><li>El juez entra con su código de juez.</li></ol>
      <p class="instr">Ya entraron <b>${st.playerCount}</b>${missing ? ` — falta${missing > 1 ? "n" : ""} <b>${missing}</b> más para poder empezar` : " ✅"}</p>
      <h2>Modo de juego</h2>
      <button id="btn-mode-judge" class="${st.mode === "judge" ? "" : "secondary"}">Con juez ⚖️</button>
      <button id="btn-mode-nojudge" class="${st.mode === "nojudge" ? "" : "secondary"}">Jugar sin juez (entre dos)</button>
      <button id="btn-mode-race" class="${st.mode === "race" ? "" : "secondary"}">🏃 Maratón (carrera con dado)</button>
      <button id="btn-mode-solo" class="${st.mode === "solo" ? "" : "secondary"}">Individual ⏱️ (reto de tiempo)</button>
      ${st.mode === "nojudge" ? `<p>Entre dos no hay robo: lo que no sepas se pierde. Y si aprietas y no aciertas nada, <b>pierdes 1 punto</b>.</p>` : ""}
      ${st.mode === "race" ? `<p>🏃 <b>Maratón:</b> carrera en un tablero de <b>30 casillas</b>. Por turnos, cada quien tira el <b>dado 🎲</b> y responde una pregunta: si acierta, avanza lo que salió; si falla, se queda. El primero en llegar a la casilla 30 gana. Sin juez.</p>` : ""}
      ${st.mode === "solo" ? `<p>Individual: la partida contra el reloj dura <b>2 minutos</b> en total. Cada reto (audio, letra o foto) se ve/escucha <b>solo 10 segundos</b>; aprieta el disco a tiempo y responde la opción múltiple (Escucha pregunta título y artista; Letra, solo el título; Foto, solo el artista). Gana quien haga más respuestas correctas en los 2 minutos.</p>` : ""}
    </div>
    <div class="card center"><h2>Invita con el link</h2><p class="share-link">${esc(shareLink())}</p><button id="btn-share">📲 Compartir sala</button><button class="secondary" id="btn-share-wa">💬 WhatsApp</button></div>`;
    if (!session.playerToken) {
      html += `<div class="card"><h2>¿Tú también juegas?</h2>
        <label>Tu nombre</label><input id="host-name" class="name" maxlength="24">
        <button id="btn-hostjoin" class="green">Anotarme como jugador</button></div>`;
    } else {
      const pv = st.playerView;
      html += `<div class="card center"><p>✅ Tú también juegas desde esta pantalla${pv && pv.me ? `, como <b>${esc(pv.me.name)}</b> — llevas <b>${pv.me.points}</b> puntos` : ""}.</p></div>`;
    }
    html += `<button id="btn-start" class="green" ${st.playerCount < minPlayers ? "disabled" : ""}>${st.mode === "solo" ? "¡A jugar! 🎲 Primera canción" : st.mode === "race" ? "¡A jugar! 🏃 ¡A correr!" : "¡A jugar! 🎲 Sorteo y primer duelo"}</button>`;
  } else if (st.phase === "finished") {
    html += st.mode === "solo" ? finishedSoloHtml(st) : st.mode === "race" ? raceFinalHtml(st) + raceBoardHtml(st) : `<div class="card center"><h2>🏆 ¡${esc(st.winner || "")} es el Music King!</h2><p class="version">${CLIENT_VERSION}</p></div>`;
    html += `<div class="card center"><button class="green" id="btn-again">${st.mode === "solo" ? "🔁 Volver a intentarlo" : "🔁 Otra partida"}</button><button class="secondary" id="btn-leave">Salir</button></div>`;
  } else if (st.mode === "race") {
    // Carrera en la pantalla principal: el TABLERO COMPLETO de 30
    // casillas con las fichas, el material de la pregunta (el audio suena
    // aquí) y la zona del turno. Si el anfitrión también juega, su dado y
    // sus opciones llegan por su vista efectiva (epv), como en el solo.
    html += raceBoardHtml(st);
    if (st.round) html += challengeHtml(st.round, true);
    if (session.playerToken && epv && epv.me) {
      html += raceTurnHtml(epv);
      html += racePanelHtml(epv);
    } else {
      html += raceTurnHtml({ mode: "race", phase: st.phase, race: st.race, me: null });
    }
  } else if (st.mode === "solo") {
    // El reloj de los 2 minutos vive en el HUD fijo (v7): en flujo era un
    // reloj gigante duplicado que empujaba el disco fuera de pantalla.
    html += challengeHtml(st.round, true);
    // Disco y opción múltiple del anfitrión-jugador (juega desde esta pantalla).
    // Con la vista efectiva (arreglo A) el disco se pinta SIEMPRE que haya
    // ronda y el anfitrión juegue, aunque el fetch extra haya fallado: el
    // quiz espera a la vista real (trae las opciones), el disco no.
    if (session.playerToken && epv && epv.me) {
      html += `<div class="card">${discHtml(epv)}</div>`;
      html += quizPanelHtml(epv);
    } else if (session.playerToken) {
      html += `<div class="card center"><p class="instr">⏳ Cargando tu disco…</p></div>`;
    }
  } else {
    html += battleLineHtml(st);
    if (epv) html += buzzHtml(epv);
    html += challengeHtml(st.round, true);
    if (st.round && (st.round.stage === "rival" || st.round.stage === "bench" || st.round.stage === "done" || st.round.stage === "open")) {
      html += `<button class="secondary" id="btn-close">⏭️ Siguiente</button>`;
    }
    // Pausa de duelos (v7): con la ronda resuelta, la pantalla principal
    // trae su «Continuar» — es el del jugador verde si el anfitrión juega
    // aquí (se envía con su token de jugador) y la salvaguarda del
    // anfitrión en cualquier caso.
    if (st.round && st.round.stage === "done") {
      html += `<div class="card center">${continueBtnHtml()}</div>`;
    }
    // Disco del anfitrión-jugador (sin número gigante en flujo: sus puntos
    // viven en el HUD fijo de la esquina, v7).
    if (session.playerToken && epv && epv.me) {
      html += `<div class="card">${discHtml(epv)}</div>`;
    } else if (session.playerToken) {
      html += `<div class="card center"><p class="instr">⏳ Cargando tu disco…</p></div>`;
    }
  }
  // Tabla de puntos (v7): durante la partida SOLO en la pantalla principal
  // pura (anfitrión que no juega en esta pantalla). En la vista combinada
  // (anfitrión-jugador) y en la de jugador la tabla se comía media
  // pantalla: su casa es la principal y la pantalla final. En la carrera
  // no hay tabla de puntos en ningún caso: mandan el tablero y las
  // posiciones (v10).
  if (st.mode !== "race" && (st.phase !== "playing" || !session.playerToken)) html += `<div class="card"><h2>Tabla de puntos</h2>${standingsTable(st.standings, st.mode)}</div>`;
  if (st.phase !== "finished") html += `<p class="center"><button class="linkish" id="btn-leave">Salir</button></p>`;
  app.innerHTML = html;
  const leave = document.getElementById("btn-leave");
  if (leave) leave.onclick = () => { session = null; saveSession(); clearInterval(pollTimer); audio.pause(); renderHome(); };
  const again = document.getElementById("btn-again");
  if (again) again.onclick = async () => { try { await api("/api/playAgain", { code: session.code, hostToken: session.token }); lastFullSig = ""; fetchState(); } catch (e) { alert(e.message); } };
  const shareBtn = document.getElementById("btn-share");
  if (shareBtn) shareBtn.onclick = async () => {
    const link = shareLink();
    if (typeof navigator !== "undefined" && navigator.share) {
      try { await navigator.share({ title: "Music King", text: "Únete a mi sala de Music King 👑", url: link }); } catch { /* compartir cancelado */ }
      return;
    }
    try { await navigator.clipboard.writeText(link); alert("Link copiado: " + link); }
    catch { alert("Copia este link: " + link); }
  };
  const waBtn = document.getElementById("btn-share-wa");
  if (waBtn) waBtn.onclick = () => { window.open("https://wa.me/?text=" + encodeURIComponent("Únete a mi sala de Music King 👑 " + shareLink()), "_blank"); };
  const hn0 = document.getElementById("host-name");
  if (hn0) hn0.value = savedName();
  const mj = document.getElementById("btn-mode-judge");
  if (mj) mj.onclick = async () => { await api("/api/setMode", { code: session.code, hostToken: session.token, mode: "judge" }); fetchState(); };
  const mn = document.getElementById("btn-mode-nojudge");
  if (mn) mn.onclick = async () => { await api("/api/setMode", { code: session.code, hostToken: session.token, mode: "nojudge" }); fetchState(); };
  const ms = document.getElementById("btn-mode-solo");
  if (ms) ms.onclick = async () => { await api("/api/setMode", { code: session.code, hostToken: session.token, mode: "solo" }); fetchState(); };
  const mr = document.getElementById("btn-mode-race");
  if (mr) mr.onclick = async () => { await api("/api/setMode", { code: session.code, hostToken: session.token, mode: "race" }); fetchState(); };
  if (session.playerToken) { wireQuiz(session.playerToken); wireRace(session.playerToken); }
  const hj = document.getElementById("btn-hostjoin");
  if (hj) hj.onclick = async () => {
    const name = document.getElementById("host-name").value.trim();
    if (!name) return alert("Escribe tu nombre");
    try { const out = await api("/api/hostJoin", { code: session.code, hostToken: session.token, name }); rememberName(name); blurActiveInput(); session.playerToken = out.token; session.playerId = out.playerId; session.name = name; saveSession(); fetchState(); }
    catch (e) { alert(e.message); }
  };
  const start = document.getElementById("btn-start");
  if (start) start.onclick = async () => { try { await api("/api/start", { code: session.code, hostToken: session.token }); fetchState(); } catch (e) { alert(e.message); } };
  const close = document.getElementById("btn-close");
  if (close) close.onclick = async () => { try { await api("/api/closeSong", { code: session.code, token: session.token }); fetchState(); } catch (e) { alert(e.message); } };
  // «Continuar» de la pausa: con el token de jugador si el verde es el
  // anfitrión-jugador; si no, con el del anfitrión (salvaguarda).
  wireContinue(epv && epv.me && st.round && st.round.firstBuzzerId === epv.me.id && session.playerToken ? session.playerToken : session.token);
  const disc = document.getElementById("disc");
  if (disc) disc.onclick = async () => { try { await api("/api/buzz", { code: session.code, token: session.playerToken }); fetchState(); } catch (e) { alert(e.message); } };
  wireAudioButtons();
}

// Al tocar un botón que arranca/mueve de pantalla, el input del nombre puede
// conservar el foco (iOS): soltarlo cierra el teclado y deja la pantalla
// limpia. El pintado ya no depende de esto (ver screenSig), es solo pulido.
function blurActiveInput() {
  const ae = document.activeElement;
  if (ae && ae.tagName === "INPUT" && typeof ae.blur === "function") ae.blur();
}

let entranceTimer = null;
function playEntrance() {
  if (!app || !app.classList || typeof app.classList.add !== "function") return;
  app.classList.remove("screen-in");
  if (typeof app.getBoundingClientRect === "function") void app.getBoundingClientRect(); // reinicia la animación
  app.classList.add("screen-in");
  // La clase se RETIRA al terminar la animación: si quedara puesta, el CSS
  // (#app.screen-in > *) animaría a cualquier hijo insertado después y cada
  // reconstrucción volvería a parpadear — esa era la mitad del bug.
  if (entranceTimer) clearTimeout(entranceTimer);
  entranceTimer = setTimeout(() => { if (app.classList && typeof app.classList.remove === "function") app.classList.remove("screen-in"); }, 700);
}

// Tick de la MISMA pantalla: se actualiza EN SITIO solo lo que corre con el
// reloj o con eventos puntuales. No se toca el innerHTML de #app: ningún nodo
// estructural se reemplaza, la foto no se recrea, el disco no reinicia su
// giro, el scroll no se mueve y los botones nunca desaparecen bajo el dedo.
function tickUpdate() {
  // Flash de calificación (v8): su temporizador lo retira a los ~1.4 s;
  // si el navegador lo ahogó en segundo plano, el primer tick tras vencer
  // lo retira igual. Vive fuera de #app: retirarlo no reconstruye nada.
  if (gradeFlash && Date.now() >= gradeFlash.until) { gradeFlash = null; paintGradeFlash(); }
  if (!session || !state) return;
  // HUD fijo: el contador general (arriba a la derecha) y los puntos
  // propios (abajo a la izquierda) se actualizan EN SITIO en cada tick.
  const hc = document.getElementById("hud-clock");
  const hp = document.getElementById("hud-points");
  if (hc || hp) {
    const pvHud = session.role === "player" ? state : hostPv(state);
    const t = pvHud ? hudTexts(pvHud) : null;
    if (t) {
      if (hc && hc.textContent !== t.clock) hc.textContent = t.clock;
      if (hp && t.points && hp.textContent !== t.points) hp.textContent = t.points;
    }
  }
  const r = state.round;
  // Cuenta de exposición de 10 s: el número en sitio; al expirar, el cuerpo
  // del reto se oculta y se vacía (una sola vez, en la transición).
  if (r && (state.mode === "solo" || state.mode === "race") && r.stage === "open") {
    const expired = soloExpired(r);
    const wrap = document.getElementById("exposure-wrap");
    if (wrap) {
      if (expired) { if (wrap.textContent !== "⏰") wrap.textContent = "⏰"; }
      else {
        const num = document.getElementById("exposure-num");
        if (num) num.textContent = String(soloRemaining(r));
        else wrap.innerHTML = `⏱️ <b id="exposure-num">${soloRemaining(r)}</b>`;
      }
    }
    const body = document.getElementById("challenge-body");
    if (body) {
      body.className = expired ? "hidden" : "";
      if (expired && body.innerHTML) body.innerHTML = "";
    }
  }
  // Estado honesto del audio: solo se reescribe su cajita si el texto cambió.
  const as = document.getElementById("audio-status");
  if (as) {
    const html = audioStatusHtml(session.role === "host");
    if (html !== audioStatusCache) { as.innerHTML = html; audioStatusCache = html; wireAudioButtons(); }
  }
  const ha = document.getElementById("help-audio");
  if (ha) {
    const html = helpAudioHtml();
    if (html !== helpAudioCache) { ha.innerHTML = html; helpAudioCache = html; wireAudioButtons(); }
  }
  // Puntos propios y estado del disco (jugador, o anfitrión que también juega).
  const pv = session.role === "player" ? state : hostPv(state);
  if (pv && pv.me) {
    const num = document.getElementById("my-points-num");
    if (num) num.textContent = String(pv.me.points);
    const lbl = document.getElementById("my-points-lbl");
    if (lbl) lbl.textContent = pv.mode === "solo" ? "puntos" : (session.role === "player" ? `puntos · Te faltan ${pv.me.toWin} para ganar` : `puntos · te faltan ${pv.me.toWin}`);
    const disc = document.getElementById("disc");
    if (disc) disc.disabled = !canBuzz(pv);
    const note = document.getElementById("disc-expired-note");
    if (note) note.className = pv.mode === "solo" && pv.round && (soloExpired(pv.round) || soloGameUp(pv)) ? "instr" : "instr hidden";
  }
}

// ---------- cada pantalla/ronda nueva abre HASTA ARRIBA (v7) ----------
// Luis: al empezar la partida o la ronda, «la letra sale a la mitad» — la
// tarjeta del reto quedaba cortada arriba, bajo la barra del navegador, y
// había que subir para leerla entera: la vista CONSERVABA el
// desplazamiento de la pantalla anterior a través de las reconstrucciones.
// Regla nueva: toda pantalla nueva (la firma de pantalla incluye la
// identidad de la ronda: startedAt y stage, así que cada ronda y cada
// apertura del quiz cuentan como pantalla nueva) se abre con scroll a 0.
// Ya NO hay auto-scroll a la zona de respuesta (la nota 2 lo pedía cuando
// la pila era larga): con la pila de una sola pantalla (100dvh) el quiz
// cabe a la vista sin bajar, y bajar solo escondía el reto.
function scrollToTop() {
  try { if (typeof window !== "undefined" && typeof window.scrollTo === "function") window.scrollTo(0, 0); } catch { /* sin scroll disponible */ }
  try { if (typeof document !== "undefined" && document.documentElement) document.documentElement.scrollTop = 0; } catch { /* sin scroll disponible */ }
  try { if (typeof document !== "undefined" && document.body) document.body.scrollTop = 0; } catch { /* sin scroll disponible */ }
}

function render() {
  // Clase de partida en curso: el CSS compacta la cabecera y los márgenes
  // para que la pantalla de juego quepa en una pantalla de teléfono.
  if (app.classList && typeof app.classList.toggle === "function") {
    try { app.classList.toggle("in-game", Boolean(session && state && state.phase === "playing")); } catch { /* sin classList */ }
  }
  // Misma firma = misma pantalla: jamás se reconstruye; solo tickUpdate().
  if (lastFullSig !== "" && fullSig() === lastFullSig) { tickUpdate(); return; }
  // Con un dedo apoyado NO se reconstruye: reemplazar el nodo tocado entre
  // el pointerdown y el click hace que iOS descarte el click (toque comido
  // = la otra cara del atorón). Se aplaza al soltar; el estado no se pierde
  // (vive en el servidor y el siguiente tick pinta lo mismo).
  // PERO el aplazamiento tiene TOPE (1.5 s): si el pointerup se perdió
  // (soltar fuera de la ventana, un diálogo, cambiar de app), la bandera
  // quedaba pegada y render() aplazaba EN BUCLE para siempre — pantalla
  // congelada en el último estado, reloj parado y SIN banner (el polling
  // estaba sano; era el pintado el que nunca llegaba). Un toque real no
  // dura 1.5 s: pasado el tope se reconstruye aunque el «dedo» siga
  // marcado. Y mientras se aplaza, tickUpdate() sí corre: los relojes de
  // la pantalla viva no se congelan.
  if (pointerDownNow && lastFullSig !== "" && Date.now() - pointerDownSince <= 1500) {
    tickUpdate();
    if (!renderDeferred) {
      renderDeferred = true;
      setTimeout(() => { renderDeferred = false; try { render(); } catch { /* reintenta el polling */ } }, 400);
    }
    return;
  }
  const prevScreen = lastScreenSig;
  renderNow();
  lastFullSig = fullSig(); // se recalcula tras pintar: renderNow puede mover quickPrevia
  lastScreenSig = screenSig();
  // Animación de entrada: solo cuando la PANTALLA cambia (navegación), no en
  // cada tick del polling ni en cambios menores de UI dentro de la pantalla.
  if (lastScreenSig !== prevScreen) playEntrance();
  // Pantalla nueva = vista hasta arriba (v7): jamás se hereda el
  // desplazamiento de la pantalla anterior.
  if (lastScreenSig !== prevScreen) scrollToTop();
}

function renderNow() {
  const snap = captureInputs();
  if (!session) { renderHome(); restoreInputs(snap); return; }
  if (!state) { app.innerHTML = "<h1>Music <span class='gold'>King</span> 👑</h1><p class='sub'>Cargando…</p>"; return; }
  // Camino rápido: mientras la sala siga en lobby se muestra la previa de un
  // solo botón, no el lobby completo de grupo.
  if (quickPrevia) {
    if (session.role === "host" && state.phase === "lobby") { renderPrevia(); restoreInputs(snap); return; }
    quickPrevia = false;
  }
  if (session.role === "host") renderHost();
  else if (session.role === "judge") renderJudge();
  else renderPlayer();
  // Las pantallas de juego también llevan el banner de conexión: si el
  // polling está cortado, el aviso se (re)pinta tras cada reconstrucción
  // (la v4 no tenía el slot en estas vistas y el polling moría en silencio).
  wireEntryRetry();
  if (pollErrorShown) entryError("Se cortó la conexión. Reintentando…");
  if (stickyVersionNotice) entryError("Hay una versión nueva del juego y tu teléfono no la cargó. Cierra esta pestaña y abre el link del juego otra vez.");
  // La pantalla final del modo solo trae el salón: se refresca al pintarla.
  if (state && state.phase === "finished" && state.mode === "solo") loadRecords();
  restoreInputs(snap);
}

// ---------- acceso NUEVO siempre (v7, Luis) ----------
// Se acabó la reanudación de sesiones: al cargar la página, cualquier
// sesión guardada se DESCARTA y se aterriza SIEMPRE en el paso 1 (el
// nombre, pre-llenado con el recordado). Nada de volver a la sala o a la
// partida anterior aunque haya quedado a medias. Única excepción: el
// link de invitación (?sala=XXXX) sigue llevando al flujo de unirse a
// esa sala — eso también es un acceso nuevo, no una reanudación (el
// parámetro ya quedó leído en SALA_PARAM y renderHome abre la sección de
// grupo con el código puesto). La sesión solo nace y vive DENTRO de la
// visita: si el servidor la da por expirada a media visita, fetchState
// aterriza con su aviso («Tu sesión expiró») como siempre.
if (session) { session = null; saveSession(); }
renderHome();
