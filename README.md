

## Despliegue en Cloudflare Workers

La versión para Cloudflare está en la carpeta `cloudflare/` (Worker + Durable Objects). Se despliega desde Cloudflare Workers & Pages conectando este repo, rama `main`, directorio raíz `cloudflare` y comando de despliegue `npx wrangler deploy`. URL pública: https://music-king.lparraaudio.workers.dev
# Music King 👑 — versión autónoma desplegable

El juego musical de duelos 1 vs 1: el ganador se queda, cada canción vale 3 puntos
(título, artista, década) y gana quien llegue a 20. Esta carpeta es una app
**autónoma**, independiente del artifact de Muse: cualquiera con el link puede
entrar desde su navegador, sin cuentas.

## Cómo correrla local

```bash
node server.js
```

Abre http://localhost:3000 — sin instalar nada (no tiene dependencias).

## Qué necesita un hosting

- **Node.js 18 o superior** (solo usa módulos built-in: `http`, `fs`, `path`, `crypto`).
- Un puerto: el servidor escucha en `process.env.PORT` (o 3000 si no se define).
- **Sin base de datos**: las salas viven en memoria (un `Map`). Si el proceso se
  reinicia, las salas en curso se pierden; para partidas caseras no importa.
- Sirve abrir **una sola instancia** (el estado no se comparte entre procesos).

## Estructura

- `server.js` — servidor HTTP + API JSON + toda la lógica del juego.
- `songs.js` — catálogo de las 20 canciones de la muestra (título, artista, año,
  década, `previewUrl`, línea de letra enmascarada y foto del artista).
- `public/` — cliente web (`index.html`, `app.js`, `style.css`). La música suena
  solo en la pantalla principal (anfitrión); los celulares son el buzzer.
  Sincronización por polling cada ~1 s contra `/api/state`.

## Modos de juego

- **Con juez**: el juez entra con su código aparte; solo él recibe las respuestas
  y califica. Tras su calificación se abre el robo del rival y luego el de la banca.
- **Sin juez** (entre dos): quien toca el disco responde de viva voz y el otro
  jugador confirma (el servidor impide autoconfirmarse). **No hay robo**: lo no
  acertado se pierde, y si apretó sin acertar nada, **pierde 1 punto** (mínimo 0).

## Verificación de datos del catálogo

- **Previews (19/20)**: URLs reales de la API pública de iTunes Search,
  verificadas por título/artista exactos y probadas por HTTP (audio, HTTP 206).
- **TQG — desviación documentada**: la API de iTunes Search **no devuelve** la
  grabación original de KAROL G & Shakira (solo covers; comprobado en tiendas
  US/MX/ES/CO y con `attribute=songTerm`). Su `previewUrl` viene de la API
  pública de Deezer ("TQG (feat. Shakira)" — KAROL G, audio verificado). Ojo:
  la URL de Deezer lleva firma con caducidad (vence a finales de 2026); si un
  día deja de sonar, hay que refrescarla.
- **Fotos (20/20)**: imágenes originales de Wikipedia/Wikimedia Commons de cada
  artista, verificadas por HTTP (imagen, HTTP 206). Caso especial: **Los
  Hermanos Rigual** no tienen foto en Wikipedia/Commons; se usa la foto de su
  **Disco de Oro por "Cuando Calienta el Sol"** (Wikimedia Commons,
  `File:DISCO DE ORO.JPG`).
- **Letras**: una línea famosa y corta por canción, con la palabra del título
  enmascarada con ▓ cuando aparece en la línea.
