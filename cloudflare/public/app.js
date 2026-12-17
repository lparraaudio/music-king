// Music King — cliente (polling cada 1s contra /api/state)
"use strict";

const app = document.getElementById("app");
const audio = document.getElementById("audio");
let session = JSON.parse(localStorage.getItem("mk-session") || "null"); // {role, code, token, playerToken, name}
let state = null;
let pollTimer = null;
let confirmParts = { title: false, artist: false, decade: false };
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
// Simplificación de la entrada (2026-12-16): el inicio son 3 botones enormes y
// las secciones de grupo/juez se despliegan solo al tocarlos.
let homeSection = null; // null | "group" | "judge"
let quickPrevia = false; // pantalla previa simple del camino rápido individual
// Fiabilidad de los clics en pantallas estáticas (p. ej. la final): si el
// estado que llega del polling es idéntico al ya pintado, no se reconstruye el
// DOM — reconstruirlo entre la pulsación y el clic se comía el primer toque
// (el botón «Salir» necesitaba varios clics). Y mientras un dedo/mouse está a
// media pulsación, tampoco se reconstruye nada.
let lastStateJson = "";
let pointerDown = false;
let pointerDownAt = 0;
if (app && typeof app.addEventListener === "function") app.addEventListener("pointerdown", () => { pointerDown = true; pointerDownAt = Date.now(); });
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  const clearPointer = () => { pointerDown = false; };
  window.addEventListener("pointerup", clearPointer);
  window.addEventListener("pointercancel", clearPointer);
  window.addEventListener("click", clearPointer, true);
}
// Red de seguridad: si un pointerup/pointercancel se pierde (webviews que se
// quedan el gesto, gestos del sistema), la bandera no puede bloquear los
// renders para siempre — una pulsación «en curso» de más de 2 s no es real.
function pointerDownActive() { return pointerDown && Date.now() - pointerDownAt < 2000; }

// Firma de la pantalla que se está mostrando (rol + fase + modo + ronda).
// Sirve para distinguir NAVEGACIÓN (cambió la pantalla: hay que pintar sí o
// sí) de un tick pasivo del polling sobre la misma pantalla (ahí sí aplican
// las protecciones de abajo). Sin esto, la protección «no pintar si un input
// tiene el foco» se convertía en un candado mortal en iOS: Safari NO mueve el
// foco al tocar un botón, así que tras escribir el nombre y tocar «¡A jugar!»
// el input seguía enfocado (y en el DOM, porque nadie pintaba) y NINGÚN tick
// pintaba jamás la partida: «le pico a Individual y no pasa nada».
let lastScreenSig = "";
function screenSig() {
  if (!session) return "home";
  if (!state) return "loading";
  const r = state.round;
  const rk = r ? [r.startedAt || "", r.stage || "", r.answererId || "", r.category || ""].join(":") : "-";
  return [session.role, quickPrevia ? "previa" : "", state.phase || "", state.mode || "", rk, state.winner || ""].join("|");
}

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
// ¿Ya se acabó el minuto total de la partida individual?
function soloGameUp(st) {
  return Boolean(st && st.solo && st.solo.endsAt && Date.now() >= st.solo.endsAt);
}

function saveSession() { localStorage.setItem("mk-session", JSON.stringify(session)); }
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

// Nombre recordado: se pide una sola vez y pre-llena todos los campos de
// nombre (unirse, anfitrión que juega, camino rápido). Editable siempre.
function savedName() { try { return localStorage.getItem("mk-name") || ""; } catch { return ""; } }
function rememberName(n) { try { if (n) localStorage.setItem("mk-name", n); } catch { /* sin storage */ } }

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

async function api(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "Error");
  return j;
}

async function fetchState() {
  if (!session) return;
  const role = session.role;
  const token = role === "player" ? session.token : session.token;
  const r = await fetch(`/api/state?code=${encodeURIComponent(session.code)}&role=${role}&token=${encodeURIComponent(token)}`);
  if (!r.ok) { // sesión inválida
    clearInterval(pollTimer); session = null; saveSession(); renderHome("Tu sesión expiró. Vuelve a entrar.");
    return;
  }
  state = await r.json();
  // Si el anfitrión también es jugador, pedimos su vista de jugador para el disco.
  if (session.role === "host" && session.playerToken) {
    const rp = await fetch(`/api/state?code=${encodeURIComponent(session.code)}&role=player&token=${encodeURIComponent(session.playerToken)}`);
    if (rp.ok) state.playerView = await rp.json();
  }
  handleAudio();
  checkSoloClocks();
  // Si la pantalla CAMBIÓ (navegación: el usuario tocó algo que mueve de
  // pantalla — entrar a la previa, arrancar la partida, terminar, etc.) se
  // pinta SIEMPRE, sin importar focos ni pulsaciones: bloquear ese pintado
  // era el bug de «le pico y no pasa nada» (en iOS el foco se queda en el
  // input del nombre y ningún tick pintaba la partida).
  // Solo si es la MISMA pantalla aplican las protecciones de los ticks
  // pasivos:
  if (screenSig() === lastScreenSig) {
    // Si el usuario está escribiendo en un input (p. ej. su nombre en el
    // lobby), no re-renderizamos este tick: el innerHTML borraría lo que está
    // escribiendo. El estado ya quedó actualizado; el siguiente tick sin foco
    // ya pinta. (La preservación de inputs cubre los demás renders.)
    const ae = document.activeElement;
    if (ae && ae.tagName === "INPUT") return;
    // A media pulsación tampoco: reconstruir el DOM entre el pointerdown y el
    // click se come el toque (el clic cae sobre un nodo que ya no existe).
    if (pointerDownActive()) return;
    // Pantalla final: el estado ya no cambia. Si el que llega es idéntico al
    // ya pintado, no se reconstruye — así los botones («Volver a intentarlo»,
    // «Salir») responden al primer clic, sin esperar al siguiente tick.
    let stateJson = "";
    try { stateJson = JSON.stringify(state); } catch { stateJson = ""; }
    if (state.phase === "finished" && stateJson && stateJson === lastStateJson) return;
    lastStateJson = stateJson;
  }
  render();
}

function startPolling() {
  clearInterval(pollTimer);
  lastStateJson = "";
  lastScreenSig = ""; // el primer estado tras (re)entrar siempre se pinta
  fetchState();
  pollTimer = setInterval(fetchState, 1000);
}

let soloEndKey = ""; // la partida solo ya se cerró por fin del minuto (una sola vez)

// Relojes del modo solo (solo actúa el cliente anfitrión):
// 1) Fin del minuto total: si no hay quiz abierto, la partida se cierra de
//    inmediato; si hay quiz abierto, se espera a que el jugador confirme
//    (el servidor califica ese quiz y cierra la partida ahí mismo).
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
    api("/api/closeSong", { code: session.code, token: session.token }).then(() => fetchState()).catch(() => {});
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
  api("/api/closeSong", { code: session.code, token: session.token }).then(() => fetchState()).catch(() => {});
}

// ---------- audio (solo suena en la pantalla principal) ----------
// Salud del audio: el indicador de "sonando" es HONESTO — solo se afirma
// cuando el elemento está reproduciendo de verdad (eventos playing/timeupdate
// recientes). Si play() es rechazado por el navegador, el stream se atasca o
// el archivo falla, la pantalla muestra «⚠️ No se oye» con los botones
// «▶️ Tocar para escuchar» y «⏭️ Saltar canción» (ver challengeHtml).
let audioHealth = { key: "", phase: "idle", since: 0, progressAt: 0 }; // phase: idle|pending|ok|bad
let helpKey = ""; // ronda para la que se pidió la ayuda de audio (letra/foto)

function trackPlay(key) {
  audioHealth = { key, phase: "pending", since: Date.now(), progressAt: 0 };
  const p = audio.play();
  if (p && typeof p.catch === "function") {
    p.catch(() => {
      if (audioHealth.key === key) { audioHealth.phase = "bad"; render(); }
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
  if (audioHealth.key) { audioHealth.phase = "bad"; render(); }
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
    if (state && state.round && state.round.category !== "escucha") { playHelp(); render(); return; }
    audioHealth.phase = "pending"; audioHealth.since = Date.now();
    const p = audio.play();
    if (p && typeof p.catch === "function") p.catch(() => { audioHealth.phase = "bad"; render(); });
    render();
  };
  const skip = document.getElementById("btn-audio-skip");
  if (skip) skip.onclick = async () => {
    // Salto por falla técnica: el servidor no castiga (ni puntos ni racha).
    try { await api("/api/closeSong", { code: session.code, token: session.token, techSkip: true }); fetchState(); }
    catch (e) { alert(e.message); }
  };
}

function handleAudio() {
  if (!session || session.role !== "host" || !state || !state.round) { audio.pause(); audioHealth.phase = "idle"; return; }
  const r = state.round;
  const key = state.code + "|" + (state.duel ? state.duel.songNumber : "") + "|" + (state.solo ? state.solo.songNumber : "") + "|" + r.category + "|" + JSON.stringify(state.duel && state.duel.duelPoints) + "|" + r.stage;
  if (r.category === "escucha" && r.stage === "open" && r.previewUrl) {
    if (state.mode === "solo" && soloExpired(r)) {
      audio.pause(); // el reto de escucha dura máximo 10 s, aunque el preview dure 30
    } else if (currentSongKey !== key) {
      currentSongKey = key;
      audio.src = r.previewUrl;
      trackPlay(key);
    }
  } else if (r.stage === "answer") {
    audio.pause(); // el buzz pausa la música
  } else if (r.category !== "escucha") {
    if (!helpPlaying) audio.pause();
  }
}
function playHelp() {
  if (state && state.round && state.round.previewUrl) {
    helpPlaying = true;
    helpKey = "help|" + state.code + "|" + state.round.startedAt;
    audio.src = state.round.previewUrl;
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

function renderHome(msg) {
  quickPrevia = false;
  const snap = captureInputs();
  app.innerHTML = `
    <h1>Music <span class="gold">King</span> 👑</h1>
    <p class="sub">El que sepa la canción, que toque su disco.</p>
    ${msg ? `<div class="announce">${esc(msg)}</div>` : ""}
    <button class="big-btn" id="btn-quick-solo">🎮 Jugar solo</button>
    <button class="big-btn secondary" id="btn-group">👥 Jugar en grupo</button>
    <button class="big-btn secondary" id="btn-judge-toggle">⚖️ Soy el juez</button>
    <div id="home-group" class="${homeSection === "group" ? "" : "hidden"}">
      <div class="card">
        <h2>Crear una sala</h2>
        <p>Eres el anfitrión: tu pantalla es la principal y ahí suena la música.</p>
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
    </div>`;
  // Pre-llenado: el código que traiga el link (?sala=XXXX) y el nombre
  // recordado. restoreInputs (al final) deja ganar a lo que el usuario ya
  // hubiera escrito en un render anterior.
  const jc0 = document.getElementById("join-code");
  if (jc0 && SALA_PARAM) jc0.value = SALA_PARAM;
  const jn0 = document.getElementById("join-name");
  if (jn0) jn0.value = savedName();
  document.getElementById("btn-quick-solo").onclick = () => {
    const n = savedName();
    if (n) startQuickSolo(n);
    else showQuickNameForm();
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
  loadRecords();
  restoreInputs(snap);
}

// ---------- camino rápido Individual (dos toques) ----------
// Crea la sala en cadena: crear → anotar al anfitrión como jugador → modo
// solo. Con nombre guardado se aterriza en la pantalla previa de un botón.
async function createSoloRoom(name) {
  const out = await api("/api/create", {});
  session = { role: "host", code: out.code, token: out.hostToken, name };
  const joined = await api("/api/hostJoin", { code: out.code, hostToken: out.hostToken, name });
  session.playerToken = joined.token;
  saveSession();
  await api("/api/setMode", { code: out.code, hostToken: out.hostToken, mode: "solo" });
}
async function startQuickSolo(name) {
  try {
    await createSoloRoom(name);
    quickPrevia = true;
    state = null;
    startPolling();
  } catch (e) { alert(e.message); if (session) startPolling(); }
}
// Sin nombre guardado, la previa lo pide ahí mismo: un campo y el botón, y
// ese mismo botón ya arranca la partida (sin pasar por el lobby).
function showQuickNameForm() {
  app.innerHTML = `
    <h1>Music <span class="gold">King</span> 👑</h1>
    <p class="sub">🎮 Individual — 1 minuto, tú contra el reloj.</p>
    <div class="card">
      <label>Tu nombre</label>
      <input id="quick-name" class="name" maxlength="24" autocomplete="off">
      <button class="green big-btn" id="btn-quick-go">▶️ ¡A jugar!</button>
    </div>
    <p class="center"><button class="linkish" id="btn-quick-back">← Volver</button></p>`;
  const input = document.getElementById("quick-name");
  if (input) { input.value = savedName(); try { input.focus(); } catch { /* sin foco */ } }
  document.getElementById("btn-quick-back").onclick = () => renderHome();
  document.getElementById("btn-quick-go").onclick = async () => {
    const name = (input ? input.value : "").trim();
    if (!name) return alert("Escribe tu nombre");
    rememberName(name);
    blurActiveInput();
    try {
      await createSoloRoom(name);
      await api("/api/start", { code: session.code, hostToken: session.token });
      startPolling();
    } catch (e) { alert(e.message); if (session) startPolling(); }
  };
}
// Pantalla previa con nombre guardado: quién juega y UN botón gigante.
// render() la pinta mientras la sala siga en lobby (ver render).
function renderPrevia() {
  const name = (session && session.name) || savedName();
  app.innerHTML = `
    <h1>Music <span class="gold">King</span> 👑</h1>
    <p class="sub">🎮 Individual — 1 minuto, tú contra el reloj.</p>
    <div class="card center">
      <p class="instr">Juegas como <b>${esc(name)}</b></p>
      <button class="green big-btn" id="btn-quick-start">▶️ ¡A jugar!</button>
    </div>
    <p class="center"><button class="linkish" id="btn-quick-leave">Salir</button></p>`;
  document.getElementById("btn-quick-start").onclick = async () => {
    try { await api("/api/start", { code: session.code, hostToken: session.token }); quickPrevia = false; fetchState(); }
    catch (e) { alert(e.message); }
  };
  document.getElementById("btn-quick-leave").onclick = () => { quickPrevia = false; session = null; saveSession(); clearInterval(pollTimer); audio.pause(); renderHome(); };
}

// Salón de récords del modo solo (global, vive en el servidor).
async function loadRecords() {
  const el = document.getElementById("records-card");
  if (!el) return;
  const empty = `<h2>🏆 Récords — Individual</h2><p>Sé el primero en implantar un récord.</p>`;
  try {
    const r = await fetch("/api/records");
    if (!r.ok) throw new Error("records");
    const rec = await r.json();
    if (!rec.bestStreak && !rec.mostCorrect) { el.innerHTML = empty; return; }
    const row = (label, e, fmt) => e ? `<p>${label}: <b>${fmt ? fmt(e.value) : e.value}</b> — ${esc(e.name)}</p>` : `<p>${label}: todavía nadie</p>`;
    el.innerHTML = `<h2>🏆 Récords — Individual</h2>` +
      row("🔥 Racha más larga de aciertos seguidos", rec.bestStreak) +
      row("🎯 Más aciertos en una partida", rec.mostCorrect);
  } catch { el.innerHTML = empty; }
}

function standingsTable(st) {
  if (!st || !st.length) return "<p>Todavía no entra nadie.</p>";
  const badge = (s) => s === "king" ? '<span class="badge king">👑 En la silla</span>' : s === "challenger" ? '<span class="badge challenger">Retador</span>' : s === "bench" ? '<span class="badge">En la cola</span>' : "";
  return `<table><tr><th>#</th><th>Jugador</th><th>Pts</th><th>Faltan</th><th></th></tr>` +
    st.map((p, i) => `<tr${i === 0 ? ' class="leader"' : ""}><td>${p.place}</td><td>${esc(p.name)} ${badge(p.status)}</td><td><b>${p.points}</b></td><td>${p.toWin}</td><td><div class="bar"><div style="width:${Math.min(100, p.points * 5)}%"></div></div></td></tr>`).join("") +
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

function challengeHtml(r, isHost) {
  if (!r) return "";
  const solo = Boolean(state && state.mode === "solo");
  const expired = solo && soloExpired(r);
  let inner = `<div class="cat">${r.category === "escucha" ? "🎵 ESCUCHA" : r.category === "letra" ? "✍️ LETRA" : "📸 FOTO"}</div>`;
  if (solo && r.stage === "open") {
    inner += expired ? `<p class="instr">⏰</p>` : `<p class="instr">⏱️ <b>${soloRemaining(r)}</b></p>`;
  }
  if (expired) {
    // Cumplidos los 10 s el reto se oculta (letra, foto y audio) hasta que el
    // anfitrión cierra la canción muerta y llega la siguiente.
  } else if (r.category === "escucha") {
    if (r.stage === "open") inner += audioStatusHtml(isHost);
  } else {
    if (r.category === "letra") inner += `<div class="lyric">“${esc(r.lyric)}”</div>`;
    if (r.category === "foto") inner += `<img class="photo" src="${esc(r.photo)}" alt="Foto del artista">`;
    // Ayuda de audio (en modo solo NO hay: rompería el reto de los 10 s).
    // Si la ayuda se pidió y no sonó, aviso honesto con reintento al toque.
    if (isHost && r.stage === "open" && !solo) {
      if (helpKey === "help|" + state.code + "|" + r.startedAt && audioBroken()) {
        inner += `<div class="announce">⚠️ No se oye</div><button id="btn-audio-play">▶️ Tocar para escuchar</button>`;
      } else {
        inner += `<button class="secondary" onclick="playHelp()">▶️ Escuchar la canción</button>`;
      }
    }
  }
  if (r.stage === "answer") inner += `<p class="instr">🎤 ${esc(r.answererName || "")}</p>`;
  if (r.stage === "rival") inner += `<p class="instr">😏 ¡Robo del rival!</p>`;
  if (r.stage === "bench") inner += `<p class="instr">🪑 ¡Robo de la banca!</p>`;
  if (r.stage === "done" && r.answers) inner += `<div class="answers">Era <b>${esc(r.answers.title)}</b> — ${esc(r.answers.artist)} (${esc(r.answers.decade)})</div>`;
  return `<div class="card">${inner}</div>`;
}

function partButtons() {
  const labels = { title: "🎵 Título", artist: "🎤 Artista", decade: "📅 Década" };
  return `<div class="part-btns">` + ["title", "artist", "decade"].map((p) =>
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
  if (confirmKey !== key) { confirmKey = key; confirmParts = { title: false, artist: false, decade: false }; }
}

function canBuzz(pv) {
  if (!pv || !pv.round || pv.phase !== "playing" || !pv.me) return false;
  const r = pv.round, me = pv.me;
  if (pv.mode === "solo") {
    // Solo se puede apretar DENTRO de los 10 s de exposición y del minuto total.
    return r.stage === "open" && !soloExpired(r) && !soloGameUp(pv);
  }
  if (r.stage === "open") return me.status === "king" || me.status === "challenger";
  if (pv.mode === "nojudge") return false;
  if (r.stage === "rival") return (me.status === "king" || me.status === "challenger") && r.answererId !== me.id;
  if (r.stage === "bench") return me.status === "bench";
  return false;
}

function discHtml(pv) {
  const me = pv.me;
  const enabled = canBuzz(pv);
  const cls = me.status === "king" ? "gold" : me.status === "challenger" ? "green" : "";
  const spinning = pv.round && pv.round.stage === "open" ? "spinning" : "";
  const expiredSolo = pv.mode === "solo" && pv.round && (soloExpired(pv.round) || soloGameUp(pv));
  return `<div class="disc-wrap"><button class="disc ${cls} ${spinning}" id="disc" ${enabled ? "" : "disabled"}><span class="label">${esc(me.name)}</span></button></div>${expiredSolo ? `<p class="instr">⏰</p>` : ""}`;
}

// Panel de opción múltiple del modo solo: llega solo a quien apretó el disco.
// Muestra SOLO la(s) pregunta(s) de la categoría (Escucha: 3; Letra: título;
// Foto: artista) — el servidor solo manda las opciones de esas partes.
// Las elecciones viven en quizChoices (fuera del DOM) para sobrevivir al render.
function quizPanelHtml(pv) {
  if (!pv || pv.mode !== "solo" || !pv.round || !pv.round.options || pv.round.stage !== "answer" || !pv.me || pv.round.answererId !== pv.me.id) return "";
  const key = "q" + pv.round.startedAt;
  if (quizKey !== key) { quizKey = key; quizChoices = {}; }
  const labels = { title: "🎵 Título", artist: "🎤 Artista", decade: "📅 Década" };
  const parts = ["title", "artist", "decade"].filter((p) => Array.isArray(pv.round.options[p]));
  let html = `<div class="card">`;
  for (const part of parts) {
    html += `<p class="quiz-label">${labels[part]}</p><div class="part-btns">` + pv.round.options[part].map((o) =>
      `<button class="part-btn opt ${quizChoices[part] === o ? "on" : ""}" data-part="${part}" data-opt="${esc(o)}">${esc(o)}</button>`).join("") + `</div>`;
  }
  const ready = parts.length > 0 && parts.every((p) => quizChoices[p]);
  html += `<button class="green" id="btn-quiz-confirm" ${ready ? "" : "disabled"}>Confirmar</button></div>`;
  return html;
}
function wireQuiz(token) {
  app.querySelectorAll(".opt").forEach((b) => {
    b.onclick = () => { quizChoices[b.dataset.part] = b.dataset.opt; render(); };
  });
  const qc = document.getElementById("btn-quiz-confirm");
  if (qc) qc.onclick = async () => {
    try { await api("/api/confirm", { code: session.code, token, choices: quizChoices }); fetchState(); }
    catch (e) { alert(e.message); }
  };
}

// Pantalla final del modo solo: se acabó el minuto. Marcador del reto:
// respuestas correctas X de Y intentadas (por pregunta) y puntos logrados.
function newRecordsHtml(st) {
  if (!st.newRecords || !st.newRecords.length) return "";
  let items = "";
  for (const r of st.newRecords) {
    if (r.type === "streak") items += `<p>🔥 ¡Nuevo récord de racha: <b>${r.value}</b> aciertos seguidos!</p>`;
    if (r.type === "game" && r.mostCorrect != null) items += `<p>🎯 ¡Nuevo récord de aciertos en una partida: <b>${r.mostCorrect}</b>!</p>`;
  }
  return items ? `<div class="card center"><h2>🏆 ¡Implantaste un récord!</h2>${items}</div>` : "";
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
  return `<div class="card center"><h2>⏰ ¡Tiempo!</h2>${lines}</div>` + newRecordsHtml(st);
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
  if (pv.announcement) html += `<div class="announce">${esc(pv.announcement)}</div>`;
  html += `<div class="mypoints"><div class="num">${me.points}</div><div class="lbl">${pv.mode === "solo" ? "puntos" : `puntos · Te faltan ${me.toWin} para ganar`}</div></div>`;
  if (pv.phase === "lobby") {
    html += `<div class="card center"><h2>Ya estás dentro ✅</h2><p>La partida la empieza el anfitrión desde la pantalla principal.</p><p>Jugadores en la sala: <b>${pv.playerCount}</b></p></div>`;
  } else if (pv.phase === "finished") {
    html += pv.mode === "solo" ? finishedSoloHtml(pv) : `<div class="card center"><h2>🏆 Ganó ${esc(pv.winner || "")}</h2></div>`;
    html += `<div class="card center"><button class="secondary" id="btn-leave">Salir</button></div>`;
  } else {
    // Durante la partida, lo esencial y en grande: la cuenta del minuto (solo),
    // el reto, el disco y los puntos propios.
    if (pv.mode === "solo" && pv.solo && pv.solo.endsAt) html += `<div class="big-timer">⏱️ ${fmtTime(Math.max(0, pv.solo.endsAt - Date.now()))}</div>`;
    if (pv.mode !== "solo") html += battleLineHtml(pv);
    html += challengeHtml(pv.round, false);
    html += discHtml(pv);
    html += quizPanelHtml(pv);
  }
  // Panel de confirmación (modo sin juez): el otro duelista confirma.
  if (pv.round && pv.round.confirmAnswers && pv.round.stage === "answer") {
    resetConfirmIfNeeded("cf" + pv.round.category + JSON.stringify(pv.duel.duelPoints) + pv.round.answererId);
    const a = pv.round.confirmAnswers;
    html += `<div class="card"><h2>Confirma la respuesta de ${esc(pv.round.answererName || "")}</h2>`;
    if (!answersRevealed || revealKey !== confirmKey) {
      html += `<button class="purple" id="btn-reveal">Ver la respuesta correcta</button>`;
    } else {
      html += `<div class="answers">Es <b>${esc(a.title)}</b> — ${esc(a.artist)} (${esc(a.decade)})</div>
        <p>Marca lo que SÍ acertó de viva voz:</p>${partButtons()}
        <button class="green" id="btn-confirm">Listo → cerrar canción</button>`;
    }
    html += `</div>`;
  }
  if (pv.phase !== "playing") html += `<div class="card"><h2>Tabla de puntos</h2>${standingsTable(pv.standings)}</div>`;
  if (pv.phase !== "finished") html += `<p class="center"><button class="linkish" id="btn-leave">Salir</button></p>`;
  app.innerHTML = html;
  const leave = document.getElementById("btn-leave");
  if (leave) leave.onclick = () => { session = null; saveSession(); clearInterval(pollTimer); renderHome(); };
  const disc = document.getElementById("disc");
  if (disc) disc.onclick = async () => { try { await api("/api/buzz", { code: session.code, token: session.token }); fetchState(); } catch (e) { alert(e.message); } };
  wireQuiz(session.token);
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
  if (st.announcement) html += `<div class="announce">${esc(st.announcement)}</div>`;
  if (st.phase === "lobby") html += `<div class="card center"><h2>Sala en espera</h2><p>Jugadores: <b>${st.playerCount}</b>. El anfitrión empieza la partida.</p></div>`;
  else if (st.phase === "finished") html += `<div class="card center"><h2>🏆 Ganó ${esc(st.winner || "")}</h2></div><div class="card center"><button class="secondary" id="btn-leave">Salir</button></div>`;
  else {
    html += battleLineHtml(st);
    html += challengeHtml(st.round, false);
    const r = st.round;
    if (r && r.answers) {
      const key = "j" + r.category + JSON.stringify(st.duel.duelPoints) + (r.answererId || "");
      if (revealKey !== key && r.stage !== "answer") { /* se mantiene oculto hasta revelar */ }
      html += `<div class="card"><h2>Respuestas correctas</h2>`;
      if (!answersRevealed || revealKey !== key) html += `<button class="purple" id="btn-reveal">Revelar respuestas</button>`;
      else html += `<div class="answers"><b>${esc(r.answers.title)}</b><br>${esc(r.answers.artist)}<br>${esc(r.answers.decade)}</div>`;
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
    }
  }
  html += `<div class="card"><h2>Tabla de puntos</h2>${standingsTable(st.standings)}</div>`;
  if (st.phase !== "finished") html += `<p class="center"><button class="linkish" id="btn-leave">Salir</button></p>`;
  app.innerHTML = html;
  const leave = document.getElementById("btn-leave");
  if (leave) leave.onclick = () => { session = null; saveSession(); clearInterval(pollTimer); renderHome(); };
  const close = document.getElementById("btn-close");
  if (close) close.onclick = async () => { try { await api("/api/closeSong", { code: session.code, token: session.token }); answersRevealed = false; fetchState(); } catch (e) { alert(e.message); } };
  if (state.round && state.round.stage === "answer" && answersRevealed) {
    wirePartButtons(async () => {
      try { await api("/api/confirm", { code: session.code, token: session.token, parts: confirmParts }); answersRevealed = false; fetchState(); }
      catch (e) { alert(e.message); }
    });
  }
}

function renderHost() {
  const st = state;
  let html = `<h1>Music <span class="gold">King</span> 👑</h1><p class="sub">Pantalla principal · Sala</p><div class="code">${esc(st.code)}</div>`;
  html += `<p class="center">Código de juez: <span class="code small">${esc(st.judgeCode || "")}</span></p>`;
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
      <button id="btn-mode-solo" class="${st.mode === "solo" ? "" : "secondary"}">Individual ⏱️ (reto de tiempo)</button>
      ${st.mode === "nojudge" ? `<p>Entre dos no hay robo: lo que no sepas se pierde. Y si aprietas y no aciertas nada, <b>pierdes 1 punto</b>.</p>` : ""}
      ${st.mode === "solo" ? `<p>Individual: tienes <b>1 minuto</b> en total. Cada reto (audio, letra o foto) se ve/escucha <b>solo 10 segundos</b>; aprieta el disco a tiempo y responde la opción múltiple (Escucha pregunta 3 cosas; Letra, solo el título; Foto, solo el artista). Gana quien haga más respuestas correctas en el minuto.</p>` : ""}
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
    html += `<button id="btn-start" class="green" ${st.playerCount < minPlayers ? "disabled" : ""}>${st.mode === "solo" ? "¡A jugar! 🎲 Primera canción" : "¡A jugar! 🎲 Sorteo y primer duelo"}</button>`;
  } else if (st.phase === "finished") {
    html += st.mode === "solo" ? finishedSoloHtml(st) : `<div class="card center"><h2>🏆 ¡${esc(st.winner || "")} es el Music King!</h2></div>`;
    html += `<div class="card center"><button class="green" id="btn-again">${st.mode === "solo" ? "🔁 Volver a intentarlo" : "🔁 Otra partida"}</button><button class="secondary" id="btn-leave">Salir</button></div>`;
  } else if (st.mode === "solo") {
    // El elemento central del modo: la cuenta regresiva del minuto, en grande.
    if (st.solo && st.solo.endsAt) html += `<div class="big-timer">⏱️ ${fmtTime(Math.max(0, st.solo.endsAt - Date.now()))}</div>`;
    html += challengeHtml(st.round, true);
    // Disco y opción múltiple del anfitrión-jugador (juega desde esta pantalla)
    if (session.playerToken && st.playerView && st.playerView.me) {
      html += `<div class="card"><div class="mypoints"><div class="num">${st.playerView.me.points}</div><div class="lbl">puntos</div></div>${discHtml(st.playerView)}</div>`;
      html += quizPanelHtml(st.playerView);
    }
  } else {
    html += battleLineHtml(st);
    html += challengeHtml(st.round, true);
    if (st.round && (st.round.stage === "rival" || st.round.stage === "bench" || st.round.stage === "done" || st.round.stage === "open")) {
      html += `<button class="secondary" id="btn-close">⏭️ Siguiente</button>`;
    }
    // Disco del anfitrión-jugador
    if (session.playerToken && st.playerView && st.playerView.me) {
      html += `<div class="card"><div class="mypoints"><div class="num">${st.playerView.me.points}</div><div class="lbl">puntos · te faltan ${st.playerView.me.toWin}</div></div>${discHtml(st.playerView)}</div>`;
    }
  }
  html += `<div class="card"><h2>Tabla de puntos</h2>${standingsTable(st.standings)}</div>`;
  if (st.phase !== "finished") html += `<p class="center"><button class="linkish" id="btn-leave">Salir</button></p>`;
  app.innerHTML = html;
  const leave = document.getElementById("btn-leave");
  if (leave) leave.onclick = () => { session = null; saveSession(); clearInterval(pollTimer); audio.pause(); renderHome(); };
  const again = document.getElementById("btn-again");
  if (again) again.onclick = async () => { try { await api("/api/playAgain", { code: session.code, hostToken: session.token }); lastStateJson = ""; fetchState(); } catch (e) { alert(e.message); } };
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
  if (session.playerToken) wireQuiz(session.playerToken);
  const hj = document.getElementById("btn-hostjoin");
  if (hj) hj.onclick = async () => {
    const name = document.getElementById("host-name").value.trim();
    if (!name) return alert("Escribe tu nombre");
    try { const out = await api("/api/hostJoin", { code: session.code, hostToken: session.token, name }); rememberName(name); blurActiveInput(); session.playerToken = out.token; session.name = name; saveSession(); fetchState(); }
    catch (e) { alert(e.message); }
  };
  const start = document.getElementById("btn-start");
  if (start) start.onclick = async () => { try { await api("/api/start", { code: session.code, hostToken: session.token }); fetchState(); } catch (e) { alert(e.message); } };
  const close = document.getElementById("btn-close");
  if (close) close.onclick = async () => { try { await api("/api/closeSong", { code: session.code, token: session.token }); fetchState(); } catch (e) { alert(e.message); } };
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

function render() {
  const before = lastScreenSig;
  renderNow();
  lastScreenSig = screenSig();
  // Animación de entrada: solo cuando la pantalla CAMBIA (navegación), no en
  // cada tick del polling — por eso cuelga de la firma y no del render.
  if (lastScreenSig !== before && app && app.classList && typeof app.classList.add === "function") {
    app.classList.remove("screen-in");
    if (typeof app.getBoundingClientRect === "function") void app.getBoundingClientRect(); // reinicia la animación
    app.classList.add("screen-in");
  }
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
  restoreInputs(snap);
}

if (session) startPolling(); else renderHome();
