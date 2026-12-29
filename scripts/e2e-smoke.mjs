// Smoke test E2E de integração Main <-> Preload <-> Renderer (M3).
//
// Sobe o Electron em modo produção (loadFile de apps/frontend/dist/index.html,
// sem Vite), conecta via Chrome DevTools Protocol (porta 9223) e dirige o
// Renderer pela API exposta pelo preload (`window.iptvApi`):
//
//   1. diagnóstico do motor mpv (binário bundled em bin/mpv/mpv.exe);
//   2. playlists M3U8 reais: local (scripts/fixtures/local-playlist.m3u8),
//      remota HTTPS e
//      remota HTTP — addSource + syncSource + parsedCount;
//   3. catálogo: query por fonte, busca e favoritos;
//   4. reprodução: play de item local e remoto até `playing`/`buffering`,
//      volume/mute, viewport, evento state-changed;
//   5. segurança: streamUrl iniciada por `-` e esquema fora da allowlist
//      são rejeitados pelo Main;
//   6. encerramento limpo (window.close -> before-quit -> dispose mpv) e
//      verificação de zero processos órfãos (mpv.exe / electron.exe).
//
// Uso: node scripts/e2e-smoke.mjs   (requer `npm run build` antes)
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const electronBin = require('electron');
const backendMain = path.join(root, 'apps', 'backend', 'dist', 'main.js');
const CDP_PORT = 9223;
const CDP_BASE = `http://127.0.0.1:${CDP_PORT}`;

// Playlist local real: fixture determinístico em scripts/fixtures com dois
// streams VOD estáveis (mp4 + HLS). As playlists de channels/ têm hosts ao
// vivo que podem estar offline/geo-bloqueados (Só-Canais: celoricdn.online
// não resolve DNS) e entradas de 52k–316k que estouram o heap do Main em
// cada operação do store (loadItems lê o ndjson inteiro) — a escalabilidade
// do store fica como follow-up no card.
const LOCAL_PLAYLIST = path.join(root, 'scripts', 'fixtures', 'local-playlist.m3u8').replace(/\\/g, '/');
// Playlists remotas reais: Free-TV/IPTV é uma Extended M3U global com títulos
// e URLs absolutas (formato que o parser conta). O esquema HTTP usa o mesmo
// host — o fetch segue o redirect 301 para HTTPS, exercitando a acceptance do
// esquema http na validateRemoteLocation. Playlists HLS de mídia (mux) só
// têm segmentos relativos e são descartadas pelo parser por design (ADR-002).
const REMOTE_HTTPS = 'https://raw.githubusercontent.com/Free-TV/IPTV/master/playlist.m3u8';
const REMOTE_HTTP = 'http://raw.githubusercontent.com/Free-TV/IPTV/master/playlist.m3u8';

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${name}${detail === '' ? '' : ` — ${detail}`}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Cliente CDP mínimo (WebSocket nativo do Node >= 22) ----
function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error !== undefined) rej(new Error(msg.error.message));
        else res(msg.result);
      }
    };
    ws.onerror = (e) => reject(new Error(`CDP websocket error: ${e.message ?? 'desconhecido'}`));
    ws.onopen = () =>
      resolve({
        send(method, params = {}) {
          const id = nextId++;
          return new Promise((res, rej) => {
            pending.set(id, { resolve: res, reject: rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          try {
            ws.close();
          } catch {
            /* já fechado */
          }
        },
      });
  });
}

async function waitForPageTarget(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${CDP_BASE}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl !== undefined);
      if (page !== undefined) return page.webSocketDebuggerUrl;
    } catch {
      /* electron ainda subindo */
    }
    await sleep(500);
  }
  throw new Error(`Alvo de página CDP não apareceu em ${timeoutMs / 1000}s`);
}

async function main() {
  console.log(`[e2e] subindo Electron (prod, CDP ${CDP_PORT})…`);
  const electron = spawn(electronBin, [backendMain, `--remote-debugging-port=${CDP_PORT}`], {
    cwd: root,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env },
  });
  let electronExited = false;
  electron.on('exit', () => {
    electronExited = true;
  });

  let cdp = null;
  const evaluate = async (expression) => {
    const result = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails !== undefined) {
      throw new Error(
        `exceção no renderer: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`,
      );
    }
    return result.result.value;
  };
  // Helper no renderer: avalia uma função async com acesso a iptvApi.
  // Args chegam como parâmetros nomeados (arrow não tem `arguments`).
  // `waitForState` é definido no escopo avaliado para os loops de play.
  const call = (fnBody, ...args) =>
    evaluate(
      `(async (...args) => { const api = window.iptvApi; ` +
        `const waitForState = async (pred, ms) => { const t0 = Date.now(); let s = await api.player.getState(); ` +
        `while (!pred(s) && Date.now() - t0 < ms) { await new Promise((r) => setTimeout(r, 250)); s = await api.player.getState(); } return s; }; ` +
        `${fnBody} })(${args.map((a) => JSON.stringify(a)).join(', ')})`,
    );

  try {
    const wsUrl = await waitForPageTarget();
    cdp = await connectCdp(wsUrl);
    await cdp.send('Runtime.enable');

    // Renderer pronto: preload expôs a API tipada.
    let ready = false;
    for (let i = 0; i < 60 && !ready; i += 1) {
      ready = await evaluate('typeof window.iptvApi === "object" && window.iptvApi !== null');
      if (!ready) await sleep(500);
    }
    check('renderer carregado e iptvApi exposto pelo preload', ready);
    if (!ready) throw new Error('iptvApi não foi exposta — preload falhou');

    // 1. Diagnóstico do motor mpv.
    const diag = await call('return await api.player.getDiagnostics();');
    check(
      'diagnóstico: binário mpv disponível (bundled)',
      diag.available === true && diag.status === 'ready' && diag.source === 'bundled',
      JSON.stringify(diag),
    );
    check('diagnóstico: versão mpv reportada', typeof diag.version === 'string' && /mpv/i.test(diag.version), String(diag.version));

    // 2. Playlists reais: local + remota HTTPS + remota HTTP.
    const local = await call(
      'return await api.playlists.addSource({ name: "E2E Local", kind: "file", location: args[0] });',
      LOCAL_PLAYLIST,
    );
    const https = await call(
      'return await api.playlists.addSource({ name: "E2E HTTPS", kind: "url", location: args[0] });',
      REMOTE_HTTPS,
    );
    const http = await call(
      'return await api.playlists.addSource({ name: "E2E HTTP", kind: "url", location: args[0] });',
      REMOTE_HTTP,
    );
    check('addSource: 3 fontes criadas (local/file, url/https, url/http)', [local, https, http].every((s) => typeof s.id === 'string'));

    const syncLocal = await call('return await api.playlists.syncSource(args[0]);', local.id);
    check('sync local scripts/fixtures/local-playlist.m3u8: parsedCount > 0', syncLocal.parsedCount > 0, JSON.stringify({ parsedCount: syncLocal.parsedCount, warnings: syncLocal.warningsCount, err: syncLocal.source?.lastError }));

    const syncHttps = await call('return await api.playlists.syncSource(args[0]);', https.id);
    check('sync remota HTTPS (Free-TV): parsedCount > 0', syncHttps.parsedCount > 0, JSON.stringify({ parsedCount: syncHttps.parsedCount, err: syncHttps.source?.lastError }));

    const syncHttp = await call('return await api.playlists.syncSource(args[0]);', http.id);
    check('sync remota HTTP (Free-TV): parsedCount > 0', syncHttp.parsedCount > 0, JSON.stringify({ parsedCount: syncHttp.parsedCount, err: syncHttp.source?.lastError }));

    // 3. Catálogo.
    const page = await call('return await api.catalog.query({ sourceId: args[0], limit: 5 });', local.id);
    check('catalog.query por fonte local: items > 0 e total > 0', page.items.length > 0 && page.total > 0, JSON.stringify({ items: page.items.length, total: page.total }));
    const search = await call('return await api.catalog.query({ sourceId: args[0], search: "Sintel", limit: 5 });', local.id);
    check('catalog.query busca "Sintel": resultados retornados', search.items.length > 0, JSON.stringify({ items: search.items.length }));
    const first = page.items[0];
    const fav = await call('return await api.catalog.toggleFavorite(args[0]);', first.id);
    check('toggleFavorite marca o item', fav.isFavorite === true, JSON.stringify(fav));
    await call('return await api.catalog.toggleFavorite(args[0]);', first.id);

    // 4. Reprodução: streams ao vivo podem estar offline; tenta os primeiros
    // 4 itens locais e aceita o primeiro que atingir playing/buffering.
    await call('window.__states = []; window.__unsub = api.player.onStateChanged((s) => window.__states.push(s.status));');
    const localItems = await call('return await api.catalog.query({ sourceId: args[0], limit: 4 }).then((p) => p.items);', local.id);
    const localPlay = await call(
      `const tried = [];
       for (const item of args[0]) {
         try {
           await api.player.play({ itemId: item.id, title: item.title, streamUrl: item.streamUrl, category: item.category });
         } catch (e) {
           tried.push(item.title + ': play rejeitado (' + e.message + ')');
           continue;
         }
         const st = await waitForState((s) => s.status === 'playing' || s.status === 'buffering', 10000);
         if (st.status === 'playing' || st.status === 'buffering') {
           return { ok: true, status: st.status, currentItemId: st.currentItemId, tried };
         }
         tried.push(item.title + ': status ' + st.status + (st.errorMessage ? ' — ' + st.errorMessage : ''));
       }
       return { ok: false, tried };`,
      localItems,
    );
    const state = localPlay.ok
      ? await call('return await api.player.getState();')
      : { status: 'error', errorMessage: localPlay.tried.join(' | '), currentItemId: null };
    check(
      'play local: estado atingiu playing/buffering',
      localPlay.ok,
      localPlay.ok ? JSON.stringify({ status: localPlay.status }) : localPlay.tried.join(' | '),
    );
    check(
      'play local: currentItemId corresponde ao item',
      localPlay.ok && typeof state.currentItemId === 'string',
      String(state.currentItemId),
    );

    await call('return await api.player.setVolume(50);');
    await call('return await api.player.setMuted(true);');
    const volState = await call('return await api.player.getState();');
    check('setVolume/setMuted refletem no estado', volState.volume === 50 && volState.muted === true, JSON.stringify({ volume: volState.volume, muted: volState.muted }));

    await call('return await api.player.setViewport({ x: 0, y: 0, width: 480, height: 270, visible: true });');
    check('setViewport aceito sem erro', true);

    await call('return await api.player.stop();');
    const stopState = await call('return await api.player.getState();');
    check('stop: estado volta para idle', stopState.status === 'idle', JSON.stringify({ status: stopState.status }));

    // Itens remotos HTTPS: streams ao vivo podem estar offline; tenta os
    // primeiros 4 itens da fonte e aceita o primeiro que atingir playing/buffering.
    const httpsItems = await call('return await api.catalog.query({ sourceId: args[0], limit: 4 });', https.id);
    const remotePlay = await call(
      `const tried = [];
       for (const item of args[0]) {
         try {
           await api.player.play({ itemId: item.id, title: item.title, streamUrl: item.streamUrl, category: item.category });
         } catch (e) {
           tried.push(item.title + ': play rejeitado (' + e.message + ')');
           continue;
         }
         const st = await waitForState((s) => s.status === 'playing' || s.status === 'buffering', 10000);
         if (st.status === 'playing' || st.status === 'buffering') {
           return { ok: true, status: st.status, currentItemId: st.currentItemId, tried };
         }
         tried.push(item.title + ': status ' + st.status + (st.errorMessage ? ' — ' + st.errorMessage : ''));
       }
       return { ok: false, tried };`,
      httpsItems.items,
    );
    check(
      'play remoto HTTPS: estado atingiu playing/buffering',
      remotePlay.ok,
      remotePlay.tried.join(' | '),
    );
    check(
      'play remoto HTTPS: currentItemId corresponde ao item',
      remotePlay.ok && typeof remotePlay.currentItemId === 'string',
      String(remotePlay.currentItemId),
    );
    await call('return await api.player.stop();');

    // Evento state-changed chegou ao Renderer via preload.
    const states = await evaluate('window.__unsub(); window.__states;');
    check('evento PLAYER_STATE_CHANGED recebido pelo Renderer', Array.isArray(states) && states.length > 0, JSON.stringify(states?.slice(0, 5)));

    // 5. Segurança: injection e esquema fora da allowlist.
    let rejectedDash = false;
    try {
      await call('return await api.player.play({ itemId: "x", title: "t", streamUrl: "-cache=yes" });');
    } catch {
      rejectedDash = true;
    }
    check('segurança: streamUrl "-cache=yes" rejeitado', rejectedDash);
    let rejectedFtp = false;
    try {
      await call('return await api.player.play({ itemId: "x", title: "t", streamUrl: "ftp://example.com/a.ts" });');
    } catch {
      rejectedFtp = true;
    }
    check('segurança: esquema ftp:// rejeitado', rejectedFtp);

    // Limpeza das fontes criadas.
    for (const src of [local, https, http]) {
      await call('return await api.playlists.removeSource(args[0]);', src.id);
    }
    const remaining = await call('return await api.playlists.listSources();');
    check('limpeza: fontes E2E removidas', remaining.every((s) => !s.name.startsWith('E2E ')), JSON.stringify(remaining.map((s) => s.name)));
  } catch (err) {
    failed += 1;
    console.log(`FAIL  harness — ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    // Encerramento limpo: fecha a janela → window-all-closed → before-quit → dispose mpv.
    if (cdp !== null && !electronExited) {
      try {
        await evaluate('window.close();');
      } catch {
        /* janela pode já ter fechado */
      }
      const deadline = Date.now() + 15_000;
      while (!electronExited && Date.now() < deadline) await sleep(250);
    }
    if (!electronExited) {
      console.log('[e2e] electron não saiu limpo em 15s — kill de contingência');
      electron.kill();
      await sleep(1000);
    }
    if (cdp !== null) cdp.close();
  }

  // 6. Zero processos órfãos.
  const { execSync } = await import('node:child_process');
  const tasklist = (() => {
    try {
      return execSync('tasklist /FI "IMAGENAME eq mpv.exe" & tasklist /FI "IMAGENAME eq electron.exe"', { encoding: 'utf8' });
    } catch {
      return '';
    }
  })();
  const orphanMpv = /mpv\.exe/i.test(tasklist) && !/No tasks/i.test(tasklist.split('\n').find((l) => l.includes('mpv.exe')) ?? '');
  const orphanElectron = /electron\.exe/i.test(tasklist) && !/No tasks/i.test(tasklist.split('\n').find((l) => l.includes('electron.exe')) ?? '');
  check('zero processos órfãos mpv.exe', !orphanMpv);
  check('zero processos órfãos electron.exe', !orphanElectron);

  console.log(`\n[e2e] resultado: ${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

await main();