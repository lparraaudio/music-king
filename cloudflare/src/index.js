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
//   El polling GET /api/state NO escribe: solo lee de memoria (y del storage si el
//   objeto fue desalojado y despierta de nuevo). Una sala sobrevive reinicios.
// - Las salas se borran solas 24 h después de la última actividad (alarma del DO),
//   para que los códigos de 4 letras se reciclen y el storage no crezca sin fin.
//
// La API pública es idéntica a la del server.js de Node: mismos endpoints, payloads,
// respuestas, mensajes de error y códigos HTTP. public/app.js no cambió ni una línea.
import {
  actions,
  authPlayer,
  isHost,
  isJudge,
  makeCode,
  makeToken,
  newRoom,
  publicState,
} from "./game.js";

const ROOM_TTL_MS = 24 * 60 * 60 * 1000; // la sala se borra tras 24 h sin actividad
const ALARM_REFRESH_MS = 60 * 60 * 1000; // reprogramar la alarma a lo sumo 1 vez/hora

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
    this.lastAlarmRefresh = 0;
    this.queue = Promise.resolve(); // mutex: serializa las peticiones a esta sala
    this.ctx.blockConcurrencyWhile(async () => {
      this.room = (await this.ctx.storage.get("room")) || null;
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
        // Eventos de récords del modo solo que la acción haya dejado en el
        // outbox: se reenvían al salón global y los récords nuevos implantados
        // durante la partida se acumulan en room.newRecords (pantalla final).
        const events = this.room.outbox || [];
        this.room.outbox = [];
        await this.persist();
        await this.refreshAlarm(false);
        if (events.length) {
          const results = await this.reportRecords(events);
          const fresh = (results || []).filter((r) => r && r.record);
          if (fresh.length && this.room.mode === "solo") {
            this.room.newRecords = [...(this.room.newRecords || []), ...fresh];
            await this.persist();
          }
        }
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

  async refreshAlarm(force) {
    const now = Date.now();
    if (!force && now - this.lastAlarmRefresh < ALARM_REFRESH_MS) return;
    this.lastAlarmRefresh = now;
    await this.ctx.storage.setAlarm(now + ROOM_TTL_MS);
  }

  async alarm() {
    this.room = null;
    await this.ctx.storage.deleteAll();
  }
}

// ---------- Durable Object global: salón de récords del modo solo ----------
// Una sola instancia ("global") compartida por todas las salas. Guarda dos
// récords vigentes: mejor racha de aciertos seguidos y más respuestas
// correctas en una partida individual (la de 1 minuto). El antiguo récord de
// "menor tiempo a 20" (fastestTime) quedó obsoleto al cambiar la mecánica del
// modo: ya no se actualiza ni se usa; si un salón en vivo lo tuviera guardado,
// simplemente queda ignorado.

export class RecordsHall {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.records = null;
    this.queue = Promise.resolve(); // mismo mutex por instancia que las salas
    this.ctx.blockConcurrencyWhile(async () => {
      this.records = (await this.ctx.storage.get("records")) || {
        bestStreak: null, // {value, name}
        mostCorrect: null, // {value, name}
        fastestTime: null, // {value (ms), name}
      };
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
      return json(200, this.records);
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

  // Aplica un evento y dice si implantó un récord nuevo (y cuál).
  apply(ev) {
    if (!ev || typeof ev !== "object") return null;
    if (ev.type === "streak") {
      const value = ev.value | 0;
      const isRecord = value > 0 && (!this.records.bestStreak || value > this.records.bestStreak.value);
      if (isRecord) this.records.bestStreak = { value, name: ev.name };
      return { type: "streak", record: isRecord, value, name: ev.name };
    }
    if (ev.type === "game") {
      const res = { type: "game", record: false, name: ev.name };
      if (
        typeof ev.correctTotal === "number" &&
        ev.correctTotal > 0 &&
        (!this.records.mostCorrect || ev.correctTotal > this.records.mostCorrect.value)
      ) {
        this.records.mostCorrect = { value: ev.correctTotal, name: ev.name };
        res.record = true;
        res.mostCorrect = ev.correctTotal;
      }
      // ev.timeMs ya no se procesa: el récord de tiempo a 20 desapareció.
      return res;
    }
    return null;
  }
}

// ---------- Worker: enruta /api/* al Durable Object de la sala ----------

const POST_ACTIONS = new Set(["join", "hostJoin", "judgeJoin", "setMode", "start", "playAgain", "buzz", "confirm", "closeSong"]);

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
