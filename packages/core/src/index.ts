/**
 * @m3udeck/core — núcleo de catálogo/playlists do M3UDeck.
 *
 * Package puro de Node (zero dependência de Electron): parser M3U/M3U8,
 * store SQLite/FTS5 com fallback NDJSON, sync, catálogo e CRUD de fontes.
 * O Desktop (apps/backend) consome este package localmente e fica dono de
 * main/ipc/player-engine/update/viewport.
 */
export * from './parser/m3u.js';
export * from './parser/classify.js';
export * from './store.js';
export * from './sync.js';
export * from './catalog.js';
export * from './playlists.js';
export * from './ids.js';
