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

function saveSession() { localStorage.setItem("mk-session", JSON.stringify(session)); }
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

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
  checkSoloTimeout();
  // Si el usuario está escribiendo en un input (p. ej. su nombre en el lobby),
  // no re-renderizamos este tick: el innerHTML borraría lo que está escribiendo.
  // El estado ya quedó actualizado; el siguiente tick sin foco ya pinta.
  const ae = document.activeElement;
  if (ae && ae.tagName === "INPUT") return;
  render();
}

function startPolling() {
  clearInterval(pollTimer);
  fetchState();
  pollTimer = setInterval(fetchState, 1000);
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
function handleAudio() {
  if (!session || session.role !== "host" || !state || !state.round) { audio.pause(); return; }
  const r = state.round;
  const key = state.code + "|" + (state.duel ? state.duel.songNumber : "") + "|" + r.category + "|" + JSON.stringify(state.duel && state.duel.duelPoints) + "|" + r.stage;
  if (r.category === "escucha" && r.stage === "open" && r.previewUrl) {
    if (state.mode === "solo" && soloExpired(r)) {
      audio.pause(); // el reto de escucha dura máximo 10 s, aunque el preview dure 30
    } else if (currentSongKey !== key) {
      currentSongKey = key;
      audio.src = r.previewUrl;
      audio.play().catch(() => {});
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
    audio.src = state.round.previewUrl;
    audio.play().catch(() => {});
    setTimeout(() => { helpPlaying = false; }, 31000);
  }
}

// ---------- vistas ----------

function renderHome(msg) {
  app.innerHTML = `
    <h1>Music <span class="gold">King</span> 👑</h1>
    <p class="sub">El que sepa la canción, que toque su disco.</p>
    ${msg ? `<div class="announce">${esc(msg)}</div>` : ""}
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
    <div class="card">
      <h2>Entrar como juez</h2>
      <label>Código de la sala</label>
      <input id="judge-room" maxlength="5" autocomplete="off">
      <label>Código de juez</label>
      <input id="judge-code" maxlength="5" autocomplete="off">
      <button id="btn-judge" class="purple">Soy el juez</button>
    </div>
    <div class="card" id="records-card">
      <h2>🏆 Récords — Individual</h2>
      <p>Cargando…</p>
    </div>`;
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
    if (!rec.bestStreak && !rec.mostCorrect && !rec.fastestTime) { el.innerHTML = empty; return; }
    const row = (label, e, fmt) => e ? `<p>${label}: <b>${fmt ? fmt(e.value) : e.value}</b> — ${esc(e.name)}</p>` : `<p>${label}: todavía nadie</p>`;
    el.innerHTML = `<h2>🏆 Récords — Individual</h2>` +
      row("🔥 Racha más larga de aciertos seguidos", rec.bestStreak) +
      row("🎯 Más aciertos en una partida", rec.mostCorrect) +
      row("⏱️ Menor tiempo en llegar a 20", rec.fastestTime, fmtTime);
  } catch { el.innerHTML = empty; }
}

function standingsTable(st) {
  if (!st || !st.length) return "<p>Todavía no entra nadie.</p>";
  const badge = (s) => s === "king" ? '<span class="badge king">👑 En la silla</span>' : s === "challenger" ? '<span class="badge challenger">Retador</span>' : s === "bench" ? '<span class="badge">En la cola</span>' : "";
  return `<table><tr><th>#</th><th>Jugador</th><th>Pts</th><th>Faltan</th><th></th></tr>` +
    st.map((p) => `<tr><td>${p.place}</td><td>${esc(p.name)} ${badge(p.status)}</td><td><b>${p.points}</b></td><td>${p.toWin}</td><td><div class="bar"><div style="width:${Math.min(100, p.points * 5)}%"></div></div></td></tr>`).join("") +
    "</table>";
}

function challengeHtml(r, isHost) {
  if (!r) return "";
  const solo = Boolean(state && state.mode === "solo");
  const expired = solo && soloExpired(r);
  let inner = `<div class="cat">${r.category === "escucha" ? "🎵 ESCUCHA" : r.category === "letra" ? "✍️ LETRA" : "📸 FOTO"}</div>`;
  if (solo && r.stage === "open") {
    inner += expired
      ? `<p class="instr">⏰ ¡Se acabó el tiempo!</p>`
      : `<p class="instr">⏱️ Te quedan <b>${soloRemaining(r)}</b> s — ¡aprieta tu disco si la sabes!</p>`;
  }
  if (expired) {
    // Cumplidos los 10 s el reto se oculta (letra, foto y audio) hasta que el
    // anfitrión cierra la canción muerta y llega la siguiente.
  } else {
    if (r.category === "letra") inner += `<div class="lyric">“${esc(r.lyric)}”</div>`;
    if (r.category === "foto") inner += `<img class="photo" src="${esc(r.photo)}" alt="Foto del artista">`;
    if (r.category === "escucha") inner += `<p class="instr">🎧 La canción está sonando…</p>`;
  }
  // En modo solo NO hay botón de ayuda: rompería el reto de los 10 s.
  if (r.category !== "escucha" && isHost && r.stage === "open" && !solo) inner += `<button class="secondary" onclick="playHelp()">Nadie la sabe → escuchar la canción</button>`;
  if (r.stage === "answer") inner += `<p class="instr">🎤 ${esc(r.answererName || "")} está respondiendo…</p>`;
  if (r.stage === "rival") inner += `<p class="instr">😏 ¡El rival puede robar lo que falte! Que toque su disco.</p>`;
  if (r.stage === "bench") inner += `<p class="instr">🪑 ¡La banca puede robar lo que quede! Que alguien toque su disco.</p>`;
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
    // Solo se puede apretar DENTRO de los 10 s de exposición.
    return r.stage === "open" && !soloExpired(r);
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
  const expiredSolo = pv.mode === "solo" && pv.round && soloExpired(pv.round);
  return `<div class="disc-wrap"><button class="disc ${cls} ${spinning}" id="disc" ${enabled ? "" : "disabled"}><span class="label">${esc(me.name)}</span></button></div>
  <p class="instr">${enabled ? "¡Toca tu disco si la sabes!" : expiredSolo ? "⏰ ¡Se acabó el tiempo!" : pv.round && pv.round.stage === "answer" ? "Alguien ya tocó su disco…" : "Espera tu momento…"}</p>`;
}

// Panel de opción múltiple del modo solo: llega solo a quien apretó el disco.
// Las elecciones viven en quizChoices (fuera del DOM) para sobrevivir al render.
function quizPanelHtml(pv) {
  if (!pv || pv.mode !== "solo" || !pv.round || !pv.round.options || pv.round.stage !== "answer" || !pv.me || pv.round.answererId !== pv.me.id) return "";
  const key = "q" + pv.round.startedAt;
  if (quizKey !== key) { quizKey = key; quizChoices = {}; }
  const labels = { title: "🎵 ¿Cuál es el título?", artist: "🎤 ¿Quién la canta?", decade: "📅 ¿De qué década es?" };
  let html = `<div class="card"><h2>Responde las tres partes</h2>`;
  for (const part of ["title", "artist", "decade"]) {
    html += `<p class="quiz-label">${labels[part]}</p><div class="part-btns">` + pv.round.options[part].map((o) =>
      `<button class="part-btn opt ${quizChoices[part] === o ? "on" : ""}" data-part="${part}" data-opt="${esc(o)}">${esc(o)}</button>`).join("") + `</div>`;
  }
  const ready = ["title", "artist", "decade"].every((p) => quizChoices[p]);
  html += `<button class="green" id="btn-quiz-confirm" ${ready ? "" : "disabled"}>Confirmar respuestas</button></div>`;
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

// Pantalla final del modo solo: resultado, tiempo total y récords nuevos.
function newRecordsHtml(st) {
  if (!st.newRecords || !st.newRecords.length) return "";
  let items = "";
  for (const r of st.newRecords) {
    if (r.type === "streak") items += `<p>🔥 ¡Nuevo récord de racha: <b>${r.value}</b> aciertos seguidos!</p>`;
    if (r.type === "game" && r.mostCorrect != null) items += `<p>🎯 ¡Nuevo récord de aciertos en una partida: <b>${r.mostCorrect}</b>!</p>`;
    if (r.type === "game" && r.fastestTime != null) items += `<p>⏱️ ¡Nuevo récord de tiempo a 20 puntos: <b>${fmtTime(r.fastestTime)}</b>!</p>`;
  }
  return items ? `<div class="card center"><h2>🏆 ¡Implantaste un récord!</h2>${items}</div>` : "";
}
function finishedSoloHtml(st) {
  return `<div class="card center"><h2>🏆 ¡Llegaste a 20 puntos!</h2><p class="instr">Tiempo total: <b>${fmtTime(st.elapsedMs)}</b></p></div>` + newRecordsHtml(st);
}

// Marcador de batalla (mejor de 5) para pantalla principal y juez.
function battleLineHtml(st) {
  const d = st.duel;
  if (!d) return "";
  const kw = (d.songsWon && d.songsWon[st.kingId]) || 0;
  const cw = (d.songsWon && d.songsWon[st.challengerId]) || 0;
  return `<p class="center">Batalla: ${esc(d.kingName || "")} <b>${kw} — ${cw}</b> ${esc(d.challengerName || "")} · Canción ${d.songNumber}${d.songNumber <= 5 ? " de 5" : ""}${d.tiebreak ? " · ⚡ DESEMPATE" : ""}</p>`;
}

function renderPlayer() {
  const pv = state;
  const me = pv.me;
  let html = `<h1>Music <span class="gold">King</span> 👑</h1>`;
  if (pv.announcement) html += `<div class="announce">${esc(pv.announcement)}</div>`;
  html += `<div class="mypoints"><div class="lbl">Llevas</div><div class="num">${me.points}</div><div class="lbl">puntos · Te faltan ${me.toWin} para ganar</div></div>`;
  if (pv.phase === "lobby") {
    html += `<div class="card center"><h2>Ya estás dentro ✅</h2><p>La partida la empieza el anfitrión desde la pantalla principal.</p><p>Jugadores en la sala: <b>${pv.playerCount}</b></p></div>`;
  } else if (pv.phase === "finished") {
    html += pv.mode === "solo" ? finishedSoloHtml(pv) : `<div class="card center"><h2>🏆 Ganó ${esc(pv.winner || "")}</h2></div>`;
  } else {
    if (pv.mode === "solo" && pv.startedAt) html += `<p class="center">⏱️ Tiempo de partida: <b>${fmtTime(Date.now() - pv.startedAt)}</b> · Canción ${pv.solo ? pv.solo.songNumber : ""}</p>`;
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
  html += `<div class="card"><h2>Tabla de puntos</h2>${standingsTable(pv.standings)}</div>`;
  html += `<p class="center"><button class="linkish" id="btn-leave">Salir</button></p>`;
  app.innerHTML = html;
  const leave = document.getElementById("btn-leave");
  if (leave) leave.onclick = () => { session = null; saveSession(); clearInterval(pollTimer); renderHome(); };
  const disc = document.getElementById("disc");
  if (disc) disc.onclick = async () => { try { await api("/api/buzz", { code: session.code, token: session.token }); fetchState(); } catch (e) { alert(e.message); } };
  wireQuiz(session.token);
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
  else if (st.phase === "finished") html += `<div class="card center"><h2>🏆 Ganó ${esc(st.winner || "")}</h2></div>`;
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
  html += `<p class="center"><button class="linkish" id="btn-leave">Salir</button></p>`;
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
      ${st.mode === "solo" ? `<p>Individual: una sola persona contra el reloj. Cada reto (audio, letra o foto) se ve/escucha <b>solo 10 segundos</b>; hay que apretar el disco a tiempo y responder la opción múltiple. A 20 puntos, contra el cronómetro y los récords.</p>` : ""}
      <h2>Dificultad</h2>
      <button id="btn-diff-baja" class="${st.difficulty === "baja" ? "" : "secondary"}">Baja 🌱</button>
      <button id="btn-diff-media" class="${st.difficulty === "media" ? "" : "secondary"}">Media 🎵</button>
      <button id="btn-diff-alta" class="${st.difficulty === "alta" ? "" : "secondary"}">Alta 🔥</button>
      <p>Baja: solo himnos que todos conocen, con la letra y la foto más fáciles. Media: las conocidas. Alta: todo el catálogo, con letra y foto difíciles.</p>
    </div>`;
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
  } else if (st.mode === "solo") {
    html += `<p class="center">Individual ⏱️ · Canción ${st.solo ? st.solo.songNumber : ""} · Dificultad ${st.difficulty} · ⏱️ ${fmtTime(Date.now() - (st.startedAt || Date.now()))}</p>`;
    html += challengeHtml(st.round, true);
    // Disco y opción múltiple del anfitrión-jugador (juega desde esta pantalla)
    if (session.playerToken && st.playerView && st.playerView.me) {
      html += `<div class="card"><h2>Tu disco, ${esc(st.playerView.me.name)}</h2><div class="mypoints"><div class="num">${st.playerView.me.points}</div><div class="lbl">tus puntos · te faltan ${st.playerView.me.toWin}</div></div>${discHtml(st.playerView)}</div>`;
      html += quizPanelHtml(st.playerView);
    }
  } else {
    html += battleLineHtml(st);
    html += `<p class="center">Modo ${st.mode === "judge" ? "con juez" : "sin juez"} · Dificultad ${st.difficulty}</p>`;
    html += challengeHtml(st.round, true);
    if (st.round && (st.round.stage === "rival" || st.round.stage === "bench" || st.round.stage === "done")) {
      html += `<button class="secondary" id="btn-close">Cerrar canción y seguir →</button>`;
    }
    if (st.round && st.round.stage === "open") {
      html += `<button class="secondary" id="btn-close">Nadie la supo → cerrar canción</button>`;
    }
    // Disco del anfitrión-jugador
    if (session.playerToken && st.playerView && st.playerView.me) {
      html += `<div class="card"><h2>Tu disco, ${esc(st.playerView.me.name)}</h2><div class="mypoints"><div class="num">${st.playerView.me.points}</div><div class="lbl">tus puntos · te faltan ${st.playerView.me.toWin}</div></div>${discHtml(st.playerView)}</div>`;
    }
  }
  html += `<div class="card"><h2>Tabla de puntos</h2>${standingsTable(st.standings)}</div>`;
  html += `<p class="center"><button class="linkish" id="btn-leave">Salir</button></p>`;
  app.innerHTML = html;
  const leave = document.getElementById("btn-leave");
  if (leave) leave.onclick = () => { session = null; saveSession(); clearInterval(pollTimer); audio.pause(); renderHome(); };
  const mj = document.getElementById("btn-mode-judge");
  if (mj) mj.onclick = async () => { await api("/api/setMode", { code: session.code, hostToken: session.token, mode: "judge" }); fetchState(); };
  const mn = document.getElementById("btn-mode-nojudge");
  if (mn) mn.onclick = async () => { await api("/api/setMode", { code: session.code, hostToken: session.token, mode: "nojudge" }); fetchState(); };
  const ms = document.getElementById("btn-mode-solo");
  if (ms) ms.onclick = async () => { await api("/api/setMode", { code: session.code, hostToken: session.token, mode: "solo" }); fetchState(); };
  for (const d of ["baja", "media", "alta"]) {
    const b = document.getElementById("btn-diff-" + d);
    if (b) b.onclick = async () => { await api("/api/setDifficulty", { code: session.code, hostToken: session.token, difficulty: d }); fetchState(); };
  }
  if (session.playerToken) wireQuiz(session.playerToken);
  const hj = document.getElementById("btn-hostjoin");
  if (hj) hj.onclick = async () => {
    const name = document.getElementById("host-name").value.trim();
    if (!name) return alert("Escribe tu nombre");
    try { const out = await api("/api/hostJoin", { code: session.code, hostToken: session.token, name }); session.playerToken = out.token; saveSession(); fetchState(); }
    catch (e) { alert(e.message); }
  };
  const start = document.getElementById("btn-start");
  if (start) start.onclick = async () => { try { await api("/api/start", { code: session.code, hostToken: session.token }); fetchState(); } catch (e) { alert(e.message); } };
  const close = document.getElementById("btn-close");
  if (close) close.onclick = async () => { try { await api("/api/closeSong", { code: session.code, token: session.token }); fetchState(); } catch (e) { alert(e.message); } };
  const disc = document.getElementById("disc");
  if (disc) disc.onclick = async () => { try { await api("/api/buzz", { code: session.code, token: session.playerToken }); fetchState(); } catch (e) { alert(e.message); } };
}

function render() {
  if (!session) return renderHome();
  if (!state) { app.innerHTML = "<h1>Music <span class='gold'>King</span> 👑</h1><p class='sub'>Cargando…</p>"; return; }
  if (session.role === "host") renderHost();
  else if (session.role === "judge") renderJudge();
  else renderPlayer();
}

if (session) startPolling(); else renderHome();
