// Catálogo Music King — punto de entrada único del catálogo para el juego.
// Los datos viven en ./songs-data.js (1,148 canciones verificadas, generado por
// scripts/build-catalog.mjs desde el catálogo grande; no editar a mano).
// Cada canción: {id, title, artist, year, decade, previewUrl, lyric, photo,
// tier, lang} y, solo en 19 de las 20 originales de la muestra, las variantes
// de dificultad lyricEasy/lyricHard/photoEasy/photoHard. game.js tolera la
// ausencia de variantes usando lyric/photo normales como respaldo.
import SONGS from "./songs-data.js";

export default SONGS;
