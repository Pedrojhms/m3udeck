// Smoke test E2E de integração Main <-> Preload <-> Renderer (M3).
//
// Sobe o Electron em modo produção (loadFile de apps/frontend/dist/index.html,
// sem Vite) com user-data-dir isolado em mkdtemp (B2 R1: nunca toca no store
// real de %APPDATA%), conecta via Chrome DevTools Protocol (porta 9223,
// sobrescrevível por E2E_CDP_PORT) e dirige o Renderer pela API exposta pelo
// preload (`window.iptvApi`):
//
//   1. diagnóstico do motor mpv (binário bundled em bin/mpv/mpv.exe);
//   2. playlists M3U8 reais: local (scripts/fixtures/local-playlist.m3u8),
//      remota HTTPS e
//      remota HTTP — addSource + syncSource + parsedCount;
//   3. catálogo: query por fonte, busca e favoritos;
//   4. reprodução: play de item local e remoto até `playing`/`buffering`,
//      retomada com startPositionSec (B1 R1: positionSec >= 4 no mpv
//      bundled), volume/mute, viewport, evento state-changed;
//   5. segurança: streamUrl iniciada por `-` e esquema fora da allowlist
//      são rejeitados pelo Main com a mensagem esperada;
//   6. encerramento limpo (window.close -> before-quit -> dispose mpv) e
//      verificação de zero processos órfãos (filtrados por PID/filhos do
//      Electron, não por nome global).
//
// Uso: node scripts/e2e-smoke.mjs   (requer `npm run build` antes)
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const electronBin = require('electron');
const backendMain = path.join(root, 'apps', 'backend', 'dist', 'main.js');
// Porta CDP fixa colide entre worktrees paralelas (nitpick 9): aceita env.
const CDP_PORT = Number(process.env.E2E_CDP_PORT ?? 9223);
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

// PIDs vivos relacionados ao Electron smoke (ele mesmo + filhos diretos,
// onde mora o mpv.exe): filtrar por PID evita o FAIL falso de qualquer
// electron.exe alheio na máquina (nitpick 3).
function aliveRelatedPids(parentPid) {
  try {
    const { execFileSync } = require('node:child_process');
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -eq ${parentPid} -or $_.ParentProcessId -eq ${parentPid} } | ForEach-Object { $_.ProcessId }`,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 15_000 },
    );
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map(Number);
  } catch {
    return [];
  }
}

let electronPid = 0;

async function main() {
  // B2 R1: store isolado — mkdtemp em tmpdir + --user-data-dir no spawn.
  // Duas execuções em worktrees paralelas não compartilham mais o store real
  // de %APPDATA% (.hermes.md §4 "Isolamento de runtime").
  const userDataDir = mkdtempSync(path.join(tmpdir(), 'iptv-e2e-smoke-'));
  console.log(`[e2e] subindo Electron (prod, CDP ${CDP_PORT}, user-data-dir isolado)…" ${userDataDir}`);
  const env = { ...process.env };
  // nitpick 7: ambiente herdado inteiro — se VITE_DEV_SERVER_URL existir no
  // shell, o smoke rodaria em modo dev em vez de produção.
  delete env.VITE_DEV_SERVER_URL;
  const electron = spawn(
    electronBin,
    [backendMain, `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${userDataDir}`],
    { cwd: root, stdio: ['ignore', 'inherit', 'inherit'], env },
  );
  electronPid = electron.pid;
  let electronExited = false;
  electron.on('exit', () => {
    electronExited = true;
  });
  // nitpick 2 (dev.mjs analog): spawn falho não pode derrubar o harness sem
  // sinalizar — registra o erro como FAIL.
  electron.on('error', (err) => {
    failed += 1;
    console.log(`FAIL  harness — electron não subiu: ${err.message}`);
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

  // Fontes criadas: a remoção vive no finally (B2 R1) — qualquer exceção
  // antes do fim não deixa fontes "E2E …" para trás no store isolado.
  const createdSources = [];
  // ids já removidos no caminho feliz: o finally não repete removeSource e
  // não polui o log com "Fonte não encontrada".
  const removedSourceIds = new Set();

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

    // B2 R1: prova de isolamento — o store do user-data-dir temporário
    // começa vazio (não é o store real de %APPDATA%).
    const initialSources = await call('return await api.playlists.listSources();');
    check(
      'isolamento: store do user-data-dir temporário começa vazio',
      Array.isArray(initialSources) && initialSources.length === 0,
      JSON.stringify(initialSources?.map((s) => s.name)),
    );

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
    createdSources.push(local);
    const https = await call(
      'return await api.playlists.addSource({ name: "E2E HTTPS", kind: "url", location: args[0] });',
      REMOTE_HTTPS,
    );
    createdSources.push(https);
    const http = await call(
      'return await api.playlists.addSource({ name: "E2E HTTP", kind: "url", location: args[0] });',
      REMOTE_HTTP,
    );
    createdSources.push(http);
    check('addSource: 3 fontes criadas (local/file, url/https, url/http)', [local, https, http].every((s) => typeof s.id === 'string'));

    const syncLocal = await call('return await api.playlists.syncSource(args[0]);', local.id);
    check('sync local scripts/fixtures/local-playlist.m3u8: parsedCount > 0', syncLocal.parsedCount > 0, JSON.stringify({ parsedCount: syncLocal.parsedCount, warnings: syncLocal.warningsCount, err: syncLocal.source?.lastError }));

    const syncHttps = await call('return await api.playlists.syncSource(args[0]);', https.id);
    check('sync remota HTTPS (Free-TV): parsedCount > 0', syncHttps.parsedCount > 0, JSON.stringify({ parsedCount: syncHttps.parsedCount, err: syncHttps.source?.lastError }));

    // nitpick 10: o host HTTP segue 301 para HTTPS antes do parse.
    const syncHttp = await call('return await api.playlists.syncSource(args[0]);', http.id);
    check('sync remota HTTP (Free-TV, redirect 301 → HTTPS): parsedCount > 0', syncHttp.parsedCount > 0, JSON.stringify({ parsedCount: syncHttp.parsedCount, err: syncHttp.source?.lastError }));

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
           return { ok: true, status: st.status, itemId: item.id, tried };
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
    // nitpick 5: compara com o id do item que de fato tocou.
    check(
      'play local: currentItemId corresponde ao item tocado',
      localPlay.ok && state.currentItemId === localPlay.itemId,
      JSON.stringify({ esperado: localPlay.itemId, recebido: state.currentItemId }),
    );

    // Retomada (B1 R1): startPositionSec precisa valer no mpv bundled. O
    // estado começa com a posição otimista (5), então a asserção exige um
    // report real de time-pos diferente de 5 e >= 4 — seek engolido em
    // silêncio (o bug original) recomeçaria do 0.
    const resume = await call(
      `const tried = [];
       for (const item of args[0]) {
         try {
           await api.player.play({ itemId: item.id, title: item.title, streamUrl: item.streamUrl, category: item.category, startPositionSec: 5 });
         } catch (e) {
           tried.push(item.title + ': play rejeitado (' + e.message + ')');
           continue;
         }
         const st = await waitForState((s) => s.status === 'playing' || s.status === 'buffering', 10000);
         if (st.status !== 'playing' && st.status !== 'buffering') {
           tried.push(item.title + ': status ' + st.status + (st.errorMessage ? ' — ' + st.errorMessage : ''));
           continue;
         }
         const t0 = Date.now();
         let pos = st.positionSec;
         let reported = false;
         while (Date.now() - t0 < 12000) {
           await new Promise((r) => setTimeout(r, 500));
           const s2 = await api.player.getState();
           if (s2.status === 'error' || s2.status === 'idle' || s2.status === 'ended') break;
           if (s2.status === 'playing' && s2.positionSec !== 5) {
             pos = s2.positionSec;
             reported = true;
             break;
           }
         }
         if (reported && pos >= 4) return { ok: true, title: item.title, pos };
         tried.push(item.title + ': positionSec=' + pos + (reported ? '' : ' (sem report real de time-pos)') + ' — esperado >= 4');
       }
       return { ok: false, tried };`,
      localItems,
    );
    check(
      'retomada: startPositionSec=5 aplicado (positionSec >= 4 no mpv bundled)',
      resume.ok,
      resume.ok ? `title=${resume.title} pos=${resume.pos}` : resume.tried.join(' | '),
    );
    await call('return await api.player.stop();');

    await call('return await api.player.setVolume(50);');
    await call('return await api.player.setMuted(true);');
    const volState = await call('return await api.player.getState();');
    check('setVolume/setMuted refletem no estado', volState.volume === 50 && volState.muted === true, JSON.stringify({ volume: volState.volume, muted: volState.muted }));

    // nitpick 8: checagem real — falha se a chamada lançar.
    let viewportOk = true;
    let viewportErr = '';
    try {
      await call('return await api.player.setViewport({ x: 0, y: 0, width: 480, height: 270, visible: true });');
    } catch (e) {
      viewportOk = false;
      viewportErr = e instanceof Error ? e.message : String(e);
    }
    check('setViewport aceito sem erro', viewportOk, viewportErr);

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
           return { ok: true, status: st.status, itemId: item.id, currentItemId: st.currentItemId, tried };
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
    // nitpick 5: compara com o id do item que de fato tocou.
    check(
      'play remoto HTTPS: currentItemId corresponde ao item tocado',
      remotePlay.ok && remotePlay.currentItemId === remotePlay.itemId,
      JSON.stringify({ esperado: remotePlay.itemId, recebido: remotePlay.currentItemId }),
    );
    await call('return await api.player.stop();');

    // Evento state-changed chegou ao Renderer via preload.
    const states = await evaluate('window.__unsub(); window.__states;');
    check('evento PLAYER_STATE_CHANGED recebido pelo Renderer', Array.isArray(states) && states.length > 0, JSON.stringify(states?.slice(0, 5)));

    // 5. Segurança: injection e esquema fora da allowlist — valida a
    // mensagem de rejeição, não só que algo lançou (nitpick 6).
    let rejectedDash = null;
    try {
      await call('return await api.player.play({ itemId: "x", title: "t", streamUrl: "-cache=yes" });');
    } catch (e) {
      rejectedDash = e instanceof Error ? e.message : String(e);
    }
    check(
      'segurança: streamUrl "-cache=yes" rejeitado com mensagem esperada',
      rejectedDash !== null && /não pode iniciar com/.test(rejectedDash),
      String(rejectedDash),
    );
    let rejectedFtp = null;
    try {
      await call('return await api.player.play({ itemId: "x", title: "t", streamUrl: "ftp://example.com/a.ts" });');
    } catch (e) {
      rejectedFtp = e instanceof Error ? e.message : String(e);
    }
    check(
      'segurança: esquema ftp:// rejeitado com mensagem esperada',
      rejectedFtp !== null && /Esquema de stream não permitido/.test(rejectedFtp),
      String(rejectedFtp),
    );

    // Limpeza das fontes criadas (o finally repete a remoção em caso de
    // exceção no meio do caminho — B2 R1).
    for (const src of createdSources) {
      await call('return await api.playlists.removeSource(args[0]);', src.id);
      removedSourceIds.add(src.id);
    }
    const remaining = await call('return await api.playlists.listSources();');
    check('limpeza: fontes E2E removidas', remaining.every((s) => !s.name.startsWith('E2E ')), JSON.stringify(remaining.map((s) => s.name)));
  } catch (err) {
    failed += 1;
    console.log(`FAIL  harness — ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    // B2 R1: remoção das fontes no finally — qualquer exceção antes deixa
    // as fontes "E2E …" apenas no store temporário, que é apagado abaixo.
    if (cdp !== null && !electronExited) {
      for (const src of createdSources) {
        if (removedSourceIds.has(src.id)) continue;
        try {
          await call('return await api.playlists.removeSource(args[0]);', src.id);
        } catch {
          /* melhor esforço: o diretório temporário é apagado no fim */
        }
      }
    }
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
      // nitpick 4: kill de contingência conta como FAIL — o encerramento
      // limpo (window.close → before-quit) é parte do contrato do smoke.
      failed += 1;
      console.log('FAIL  encerramento limpo — electron não saiu em 15s, kill de contingência');
      electron.kill();
      await sleep(1000);
    }
    if (cdp !== null) cdp.close();
    rmSync(userDataDir, { recursive: true, force: true });
  }

  // 6. Zero processos órfãos — filtrados por PID do Electron e filhos
  // diretos (onde mora o mpv.exe), não por nome global (nitpick 3).
  let related = aliveRelatedPids(electronPid);
  const orphanDeadline = Date.now() + 8_000;
  while (related.length > 0 && Date.now() < orphanDeadline) {
    await sleep(500);
    related = aliveRelatedPids(electronPid);
  }
  check('zero processos órfãos (electron + filhos diretos)', related.length === 0, JSON.stringify(related));

  console.log(`\n[e2e] resultado: ${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

await main();