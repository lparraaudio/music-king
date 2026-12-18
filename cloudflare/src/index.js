// Music King — Cloudflare Worker + Durable Object (plan Free, SQLite).
//
// Arquitectura:
// - Los archivos de public/ se sirven como Workers Static Assets (ver wrangler.toml).
//   /api/* y el cascarón (/, index, app.js, style.css) pasan primero por este
//   Worker (run_worker_first); el cascarón solo se sella con Cache-Control:
//   no-cache como blindaje anti-caché. El resto de estáticos no gasta requests.
// - Cada sala es UN Durable Object, direccionado por su código de 4 letras
//   (idFromName(code)). Así el estado de una sala tiene un único dueño serializado:
//   dos celulares tocando el disco a la vez no se pisan, y salas distintas no se
//   bloquean entre sí (un DO global sí serializaría todas las salas juntas).
// - El estado se guarda en el storage SQLite del DO tras cada acción que muta.
//   El polling GET /api/state normalmente solo lee de memoria (y del storage
//   si el objeto fue desalojado y despierta de nuevo); la única escritura de
//   una lectura es la finalización de la partida timed al agotarse los
//   2 minutos (nota 5), que no puede depender de que el cliente llame nada.
//   Una sala sobrevive reinicios.
// - Las salas se borran solas 24 h después de la última actividad (alarma del
//   DO), para que los códigos de 4 letras se reciclen y el storage no crezca
//   sin fin. La misma alarma finaliza las partidas timed abandonadas.
//
// La API pública conserva los endpoints y payloads del server.js de Node.
import {
  actions,
  authPlayer,
  expireRaceQuestionIfNeeded,
  expireSoloAnswerIfNeeded,
  expireSoloOpenRoundIfNeeded,
  finalizeSoloIfTimeUp,
  isHost,
  isJudge,
  makeCode,
  makeToken,
  newRoom,
  publicState,
  SERVER_VERSION,
  soloTimeUp,
} from "./game.js";

const ROOM_TTL_MS = 24 * 60 * 60 * 1000; // la sala se borra tras 24 h sin actividad
const ALARM_REFRESH_MS = 60 * 60 * 1000; // reprogramar la alarma a lo sumo 1 vez/hora
// Nota 5: la partida individual (timed) se finaliza del lado del servidor.
// La alarma despierta poco después de que se acaban los 2 minutos y cierra
// la partida aunque el cliente haya desaparecido; si en ese momento hay un
// quiz abierto (que por regla se puede terminar y cuenta), se le da una
// gracia y la alarma vuelve al cumplirse: pasado ese plazo se cierra sí o sí.
const SOLO_FINALIZE_DELAY_MS = 1500;
const SOLO_QUIZ_GRACE_MS = 30000;

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

const normalizeCode = (code) => String(code || "").toUpperCase().trim();

// ---------- Durable Object: una sala ----------

export class MusicKingRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.room = null; // estado en memoria; la copia durable vive en ctx.storage
    this.ttlAt = 0; // cuándo toca borrar la sala (24 h sin actividad)
    this.lastAlarmRefresh = 0;
    this.queue = Promise.resolve(); // mutex: serializa las peticiones a esta sala
    this.ctx.blockConcurrencyWhile(async () => {
      this.room = (await this.ctx.storage.get("room")) || null;
      this.ttlAt = (await this.ctx.storage.get("ttlAt")) || 0;
    });
  }

  // Serializa el manejo de peticiones: sin esto, dos acciones simultáneas podrían
  // entrelazarse en los await de storage y pisarse el estado.
  fetch(request) {
    const run = () => this.handle(request);
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  async handle(request) {
    const url = new URL(request.url);

    if (url.pathname === "/init" && request.method === "POST") {
      if (this.room) return json(409, { error: "Código ocupado" }); // interno: el Worker reintenta con otro código
      const { code, judgeCode, hostToken } = await request.json();
      this.room = newRoom(code, judgeCode, hostToken);
      await this.persist();
      await this.refreshAlarm(true);
      return json(200, { created: true });
    }

    if (url.pathname === "/state" && request.method === "GET") {
      if (!this.room) return json(404, { error: "Sala no encontrada" });
      const role = url.searchParams.get("role");
      const token = url.searchParams.get("token") || "";
      let requester = null;
      if (role === "host") {
        if (!isHost(this.room, token)) return json(403, { error: "No autorizado" });
      } else if (role === "judge") {
        if (!isJudge(this.room, token)) return json(403, { error: "No autorizado" });
      } else if (role === "player") {
        requester = authPlayer(this.room, token);
        if (!requester) return json(403, { error: "No autorizado" });
      } else {
        return json(400, { error: "Rol inválido" });
      }
      // Nota 5 (respaldo): si los 2 minutos ya se acabaron y no hay un quiz
      // abierto, la partida se finaliza AQUÍ, en la lectura, sin esperar a
      // que el cliente llame nada: sus récords se escriben igual.
      if (finalizeSoloIfTimeUp(this.room)) {
        await this.persist();
        await this.flushOutbox();
        await this.scheduleAlarm();
      }
      // v20261217-6: la muerte de la ronda tampoco depende del cliente.
      // Una ronda «open» que pasó sus 10 s sin buzz se cierra AQUÍ (la
      // cerraba el cliente anfitrión con closeSong: si su cliente estaba
      // viejo o roto, la ronda vivía para siempre), y un quiz «answer»
      // abandonado más allá de su gracia se califica como todo mal. El
      // estado que se sirve YA trae la ronda siguiente.
      if (expireSoloAnswerIfNeeded(this.room) || expireSoloOpenRoundIfNeeded(this.room)) {
        await this.persist();
        await this.flushOutbox();
        await this.scheduleAlarm();
      }
      // v20261217-10: la pregunta del Maratón grupal tampoco muere solo si
      // el cliente del jugador reporta el timeout: si sus 10 s vencieron,
      // la pregunta se cierra AQUÍ (quien tenía el turno se queda en su
      // casilla y el dado pasa al siguiente) y el estado ya trae el turno
      // nuevo.
      if (expireRaceQuestionIfNeeded(this.room)) {
        await this.persist();
        await this.scheduleAlarm();
      }
      return json(200, publicState(this.room, role, requester));
    }

    if (url.pathname === "/action" && request.method === "POST") {
      const { name, body } = await request.json();
      if (!this.room) return json(400, { error: "Sala no encontrada" });
      const fn = actions[name];
      if (!fn) return json(404, { error: "Acción no encontrada" });
      const backup = structuredClone(this.room);
      try {
        const out = fn(this.room, body || {});
        await this.persist();
        await this.refreshAlarm(false);
        await this.flushOutbox();
        // Si la acción dejó corriendo una partida timed, la alarma debe
        // despertar al final de los 2 minutos (nota 5), no en 24 h.
        await this.scheduleAlarm();
        return json(200, out || { ok: true });
      } catch (e) {
        this.room = backup; // una acción rechazada no deja el estado a medias
        return json(e.clientError ? 400 : 500, { error: e.message });
      }
    }

    return json(404, { error: "Acción no encontrada" });
  }

  async persist() {
    await this.ctx.storage.put("room", this.room);
  }

  // Reenvía al salón global los eventos de récords que la partida dejó en
  // el outbox y acumula en room.newRecords los récords recién implantados
  // (para la pantalla final). Se usa tras cada acción y en las
  // finalizaciones del servidor (lectura de estado y alarma).
  async flushOutbox() {
    const events = this.room.outbox || [];
    this.room.outbox = [];
    if (!events.length) return;
    const results = await this.reportRecords(events);
    const fresh = (results || []).filter((r) => r && r.record);
    if (fresh.length && this.room.mode === "solo") {
      this.room.newRecords = [...(this.room.newRecords || []), ...fresh];
      await this.persist();
    }
  }

  // Reenvía los eventos de récords al Durable Object global (salón de récords).
  // Si el salón no responde, la partida no se cae: se devuelve null.
  async reportRecords(events) {
    try {
      const stub = this.env.RECORDS.get(this.env.RECORDS.idFromName("global"));
      const res = await stub.fetch("https://records/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ events }),
      });
      if (!res.ok) return null;
      const j = await res.json();
      return j.results || null;
    } catch {
      return null;
    }
  }

  // La alarma de la sala despierta en el momento MÁS cercano entre:
  // (a) el fin de los 2 minutos de una partida timed en curso (+ un respiro),
  //     para finalizarla del lado del servidor sí o sí (nota 5), y
  // (b) el borrado de la sala tras 24 h sin actividad (ttlAt).
  async scheduleAlarm() {
    if (!this.room) return;
    const candidates = [];
    if (this.ttlAt) candidates.push(this.ttlAt);
    if (this.room.mode === "solo" && this.room.phase === "playing" && this.room.startedAt) {
      candidates.push(this.room.startedAt + (this.room.soloDurationMs || 120000) + SOLO_FINALIZE_DELAY_MS);
    }
    if (!candidates.length) return;
    await this.ctx.storage.setAlarm(Math.min(...candidates));
  }

  async refreshAlarm(force) {
    const now = Date.now();
    if (!force && now - this.lastAlarmRefresh < ALARM_REFRESH_MS) return;
    this.lastAlarmRefresh = now;
    this.ttlAt = now + ROOM_TTL_MS;
    await this.ctx.storage.put("ttlAt", this.ttlAt);
    await this.scheduleAlarm();
  }

  async alarm() {
    const now = Date.now();
    if (this.room && soloTimeUp(this.room)) {
      // Nota 5: se acabaron los 2 minutos. Si hay un quiz abierto, tiene su
      // gracia (por regla se puede terminar y cuenta): la alarma vuelve al
      // cumplirse la gracia y entonces cierra sí o sí, haya cliente o no.
      const endsAt = this.room.startedAt + (this.room.soloDurationMs || 120000);
      if (this.room.round && this.room.round.stage === "answer" && now < endsAt + SOLO_QUIZ_GRACE_MS) {
        await this.ctx.storage.setAlarm(endsAt + SOLO_QUIZ_GRACE_MS);
        return;
      }
      if (finalizeSoloIfTimeUp(this.room, true)) {
        await this.persist();
        await this.flushOutbox();
      }
      await this.scheduleAlarm(); // la siguiente cita es el borrado (24 h)
      return;
    }
    if (!this.room || now >= this.ttlAt - 1000) {
      this.room = null;
      await this.ctx.storage.deleteAll();
      return;
    }
    await this.scheduleAlarm(); // alarma temprana o ajena: se reprograma
  }
}

// ---------- Durable Object global: salón de récords del modo solo ----------
// Una sola instancia ("global") compartida por todas las salas. Desde la
// v11 el salón guarda un TOP 3 POR JUGADOR en cada categoría viva (racha
// más larga y más aciertos en una partida individual timed): cada nombre
// aparece una sola vez por categoría, con su mejor marca; los empates
// conviven (en empate manda la antigüedad: primero el que lo logró
// antes). Antes el salón solo guardaba al campeón y solo cambiaba al
// SUPERARLO: un amigo empató el 13 de Parra y no quedó registrado — por
// eso Luis pidió el top 3. Los campos de siempre (bestStreak/mostCorrect)
// se siguen alimentando como el #1 de cada lista, por compatibilidad.
// La tercera entrada histórica, más aciertos en un Quiz Maratón
// (mostMarathon), quedó SIN USO en la v10: el Maratón individual se quitó
// y el grupal (carrera) no reporta récords — el dato guardado se conserva
// en el salón pero ya no se alimenta ni se despliega en la tarjeta. El
// antiguo récord de "menor tiempo a 20" (fastestTime) quedó obsoleto al
// cambiar la mecánica del modo: ya no se actualiza ni se usa; si un salón
// en vivo lo tuviera guardado, simplemente queda ignorado.

// Inserta/actualiza la marca de UN jugador en una lista Top 3: si el
// jugador ya está, solo mejora su propio renglón (nunca se duplica) y su
// antigüedad se renueva (logró la marca nueva ahora); si no está, entra
// con la antigüedad del momento. Orden: marca descendente y, en empate,
// primero el de menor seq (el que lo logró antes). Devuelve la lista
// recortada a 3, el puesto del jugador (-1 si quedó fuera) y si su
// renglón cambió (mejora o entrada al top 3).
// La identidad del jugador no distingue mayúsculas ni espacios de los
// bordes: «PARRA» y «Parra» son el mismo renglón (v12; en vivo el salón
// llegó a mostrarlos como dos jugadores en la racha).
const topKey = (name) => String(name || "").trim().toLowerCase();
// Fusiona duplicados por identidad quedándose con la mejor marca (y la
// grafía de esa marca; en empate, la más antigua).
function mergeTop(list) {
  const byKey = new Map();
  for (const e of list || []) {
    if (!e || !topKey(e.name)) continue;
    const cur = byKey.get(topKey(e.name));
    if (!cur || e.value > cur.value || (e.value === cur.value && (e.seq || 0) < (cur.seq || 0))) {
      byKey.set(topKey(e.name), { ...e });
    }
  }
  return [...byKey.values()]
    .sort((a, b) => b.value - a.value || (a.seq || 0) - (b.seq || 0))
    .slice(0, 3);
}
function upsertTop(list, name, value) {
  if (!name || !(value > 0)) return { list: mergeTop(list), rank: -1, changed: false };
  const arr = mergeTop(list);
  const nextSeq = () => arr.reduce((m, e) => Math.max(m, e.seq || 0), 0) + 1;
  const ex = arr.find((e) => topKey(e.name) === topKey(name));
  let changed = false;
  if (ex) {
    if (value > ex.value) { ex.value = value; ex.name = name; ex.seq = nextSeq(); changed = true; }
  } else {
    arr.push({ value, name, seq: nextSeq() });
    changed = true;
  }
  arr.sort((a, b) => b.value - a.value || (a.seq || 0) - (b.seq || 0));
  const top = arr.slice(0, 3);
  const rank = top.findIndex((e) => topKey(e.name) === topKey(name));
  if (rank === -1) changed = false; // entró a la lista pero no al top 3
  return { list: top, rank, changed };
}
const pubEntry = (e) => (e ? { value: e.value, name: e.name } : null);
const pubTop = (list) => (list || []).map(pubEntry);

export class RecordsHall {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.records = null;
    this.queue = Promise.resolve(); // mismo mutex por instancia que las salas
    this.ctx.blockConcurrencyWhile(async () => {
      this.records = (await this.ctx.storage.get("records")) || {
        bestStreak: null, // {value, name} — espejo del #1 de topStreak
        mostCorrect: null, // {value, name} — espejo del #1 de topCorrect
        mostMarathon: null, // {value, name}
        fastestTime: null, // {value (ms), name}
        topStreak: [], // Top 3 por jugador: [{value, name, seq}]
        topCorrect: [], // Top 3 por jugador: [{value, name, seq}]
      };
      // Salones creados antes del maratón no traen la entrada nueva.
      if (!("mostMarathon" in this.records)) this.records.mostMarathon = null;
      // Migración v11: las listas Top 3 se siembran con los récords
      // vigentes — quedan como el #1 de cada lista; nadie pierde su lugar.
      let migrated = false;
      if (!Array.isArray(this.records.topStreak)) {
        this.records.topStreak = this.records.bestStreak ? [{ ...this.records.bestStreak, seq: 1 }] : [];
        migrated = true;
      }
      if (!Array.isArray(this.records.topCorrect)) {
        this.records.topCorrect = this.records.mostCorrect ? [{ ...this.records.mostCorrect, seq: 1 }] : [];
        migrated = true;
      }
      // v12: fusiona renglones duplicados por mayúsculas («PARRA»/«Parra»)
      // que ya vivan en el salón, sin esperar a la siguiente partida.
      const mergedStreak = mergeTop(this.records.topStreak);
      const mergedCorrect = mergeTop(this.records.topCorrect);
      if (JSON.stringify(mergedStreak) !== JSON.stringify(this.records.topStreak) ||
          JSON.stringify(mergedCorrect) !== JSON.stringify(this.records.topCorrect)) {
        this.records.topStreak = mergedStreak;
        this.records.topCorrect = mergedCorrect;
        this.records.bestStreak = pubEntry(mergedStreak[0]);
        this.records.mostCorrect = pubEntry(mergedCorrect[0]);
        migrated = true;
      }
      if (migrated) await this.ctx.storage.put("records", this.records);
    });
  }

  fetch(request) {
    const run = () => this.handle(request);
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  async handle(request) {
    const url = new URL(request.url);
    if (url.pathname === "/get" && request.method === "GET") {
      // serverVersion: el inicio (sin sesión, sin polling) también hace el
      // handshake anti-caché comparando contra su CLIENT_VERSION. Las
      // listas Top 3 salen limpias (sin el seq interno de antigüedad).
      return json(200, {
        bestStreak: this.records.bestStreak,
        mostCorrect: this.records.mostCorrect,
        mostMarathon: this.records.mostMarathon,
        fastestTime: this.records.fastestTime,
        topStreak: pubTop(this.records.topStreak),
        topCorrect: pubTop(this.records.topCorrect),
        serverVersion: SERVER_VERSION,
      });
    }
    if (url.pathname === "/report" && request.method === "POST") {
      const { events } = await request.json();
      const results = [];
      for (const ev of events || []) results.push(this.apply(ev));
      await this.ctx.storage.put("records", this.records);
      return json(200, { results });
    }
    return json(404, { error: "Acción no encontrada" });
  }

  // Aplica un evento y dice si el jugador implantó/entró al Top 3 (y en
  // qué puesto). Los campos de siempre quedan como espejo del #1.
  apply(ev) {
    if (!ev || typeof ev !== "object") return null;
    if (ev.type === "streak") {
      const value = ev.value | 0;
      const r = upsertTop(this.records.topStreak, ev.name, value);
      this.records.topStreak = r.list;
      this.records.bestStreak = pubEntry(r.list[0]);
      return { type: "streak", record: r.changed, value, name: ev.name, rank: r.rank };
    }
    if (ev.type === "game") {
      const res = { type: "game", record: false, name: ev.name };
      if (typeof ev.correctTotal === "number" && ev.correctTotal > 0) {
        const r = upsertTop(this.records.topCorrect, ev.name, ev.correctTotal);
        this.records.topCorrect = r.list;
        this.records.mostCorrect = pubEntry(r.list[0]);
        if (r.changed) {
          res.record = true;
          res.mostCorrect = ev.correctTotal;
          res.rank = r.rank;
        }
      }
      // ev.timeMs ya no se procesa: el récord de tiempo a 20 desapareció.
      return res;
    }
    if (ev.type === "marathonGame") {
      // Récord propio del Quiz Maratón, separado del de la partida timed.
      const res = { type: "marathonGame", record: false, name: ev.name };
      if (
        typeof ev.correctTotal === "number" &&
        ev.correctTotal > 0 &&
        (!this.records.mostMarathon || ev.correctTotal > this.records.mostMarathon.value)
      ) {
        this.records.mostMarathon = { value: ev.correctTotal, name: ev.name };
        res.record = true;
        res.mostMarathon = ev.correctTotal;
      }
      return res;
    }
    return null;
  }
}

// ---------- Worker: enruta /api/* al Durable Object de la sala ----------

const POST_ACTIONS = new Set(["join", "hostJoin", "judgeJoin", "setMode", "start", "playAgain", "buzz", "confirm", "answer", "closeSong", "continueRound", "rollDice"]);

function roomStub(env, code) {
  return env.ROOMS.get(env.ROOMS.idFromName(code));
}

async function createRoom(env) {
  // El código de sala y el de juez son de 4 letras sin ambiguas, como en el original.
  // Mejora menor: aquí el código de juez nunca coincide con el de la sala.
  for (let attempt = 0; attempt < 50; attempt++) {
    const code = makeCode();
    let judgeCode = makeCode();
    while (judgeCode === code) judgeCode = makeCode();
    const hostToken = makeToken();
    const stub = roomStub(env, code);
    const res = await stub.fetch("https://room/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, judgeCode, hostToken }),
    });
    if (res.status === 200) return json(200, { code, judgeCode, hostToken });
    if (res.status !== 409) return json(500, { error: "No se pudo crear la sala" });
    // 409: ese código ya tiene una sala viva; se intenta con otro.
  }
  return json(500, { error: "No se pudo crear la sala" });
}

async function handleApi(request, env, url) {
  if (url.pathname === "/api/records" && request.method === "GET") {
    const stub = env.RECORDS.get(env.RECORDS.idFromName("global"));
    return stub.fetch("https://records/get", { method: "GET" });
  }

  if (url.pathname === "/api/state" && request.method === "GET") {
    const code = normalizeCode(url.searchParams.get("code"));
    if (!code) return json(404, { error: "Sala no encontrada" });
    const stub = roomStub(env, code);
    const inner = new URL("https://room/state");
    inner.search = url.search;
    return stub.fetch(inner.toString(), { method: "GET" });
  }

  if (request.method === "POST") {
    const name = url.pathname.slice(5); // después de "/api/"
    if (name !== "create" && !POST_ACTIONS.has(name)) {
      return json(404, { error: "Acción no encontrada" });
    }
    let body = {};
    const text = await request.text();
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      return json(400, { error: "JSON inválido" });
    }
    if (name === "create") return createRoom(env);
    const code = normalizeCode(body && body.code);
    if (!code) return json(400, { error: "Sala no encontrada" });
    const stub = roomStub(env, code);
    return stub.fetch("https://room/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, body }),
    });
  }

  // Igual que el servidor Node: cualquier otra ruta cae al fallback de la SPA.
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) return handleApi(request, env, url);
    const res = await env.ASSETS.fetch(request);
    // Blindaje anti-caché del cascarón: el HTML y el JS/CSS de la app se
    // sellan con Cache-Control: no-cache — el navegador puede guardarlos pero
    // debe revalidar (ETag) antes de usarlos, así un despliegue nuevo llega
    // siempre al teléfono. Junto con el ?v= de index.html, ningún cliente se
    // queda mezclando versiones viejas y nuevas (bug «no pasa nada»).
    const ct = res.headers.get("Content-Type") || "";
    const shellPath = url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/app.js" || url.pathname === "/style.css";
    if (shellPath || ct.includes("text/html")) {
      const out = new Response(res.body, res);
      out.headers.set("Cache-Control", "no-cache");
      return out;
    }
    return res;
  },
};
