// Orquestrador do `npm run dev` na raiz do monorepo (M3).
//
// Sequência determinística:
//   1. builda os contratos (@m3udeck/contracts);
//   2. builda o core (@m3udeck/core) e o gateway (@m3udeck/gateway) — o
//      backend resolve ambos pelo dist dos packages (M6);
//   3. builda o backend Electron (tsc → apps/backend/dist/main.js + preload.cjs);
//   4. sobe o Vite do frontend (apps/frontend) e espera a URL real do dev server;
//   5. sobe o Electron com VITE_DEV_SERVER_URL apontando para o Vite.
//
// Encerramento: Ctrl+C (ou exit do Electron) mata os dois filhos — o Main
// intercepta `before-quit` e faz o dispose do mpv filho (zero processos órfãos).
//
// VITE_PORT é repassado ao Vite (config já o respeita); útil em worktrees
// paralelas.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const node = process.execPath;
const tscBin = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
const viteBin = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
const electronBin = require('electron'); // caminho absoluto do electron.exe
const backendMain = path.join(root, 'apps', 'backend', 'dist', 'main.js');
const frontendDir = path.join(root, 'apps', 'frontend');

const VITE_READY_TIMEOUT_MS = 60_000;

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: root, stdio: 'inherit', ...opts });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(' ')} exited ${code}`)),
    );
  });
}

function startVite() {
  return new Promise((resolve, reject) => {
    const child = spawn(node, [viteBin], {
      cwd: frontendDir,
      // O logger do Vite pode escrever no stdout ou no stderr: ambos são
      // capturados (e repassados) para que o parser do URL funcione.
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    let settled = false;
    let buffer = '';
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        if (child.exitCode === null) child.kill();
        reject(new Error(`Vite não ficou pronto em ${VITE_READY_TIMEOUT_MS / 1000}s`));
      }
    }, VITE_READY_TIMEOUT_MS);
    const onData = (chunk) => {
      process.stdout.write(chunk);
      if (settled) return;
      // O URL pode ser dividido entre chunks e cercado de códigos ANSI:
      // acumula o buffer, remove ANSI e então casa.
      buffer += chunk;
      // eslint-disable-next-line no-control-regex -- ESC da sequência ANSI de cor do Vite.
      const plain = buffer.replace(/\x1b\[[0-9;]*m/g, '');
      const match = plain.match(/http:\/\/(localhost|127\.0\.0\.1):(\d+)\//);
      if (match !== null) {
        settled = true;
        clearTimeout(timer);
        resolve({ child, url: `http://localhost:${match[2]}/` });
      }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', onData);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', onData);
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Vite exited ${code} antes de ficar pronto`));
      }
    });
  });
}

async function main() {
  // Contratos, core, gateway e backend via tsc direto (npm.cmd não spawna sem
  // shell no Windows). Core e gateway precisam do dist antes do backend, que
  // os resolve por @m3udeck/core e @m3udeck/gateway (M6).
  await run(node, [tscBin, '-p', path.join(root, 'packages', 'contracts', 'tsconfig.json')]);
  await run(node, [tscBin, '-p', path.join(root, 'packages', 'core', 'tsconfig.json')]);
  await run(node, [tscBin, '-p', path.join(root, 'packages', 'gateway', 'tsconfig.json')]);
  await run(node, [tscBin, '-p', path.join(root, 'apps', 'backend', 'tsconfig.json')]);

  const { child: vite, url } = await startVite();
  console.log(`[dev] Vite em ${url} — subindo Electron com VITE_DEV_SERVER_URL`);

  const electron = spawn(electronBin, [backendMain], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, VITE_DEV_SERVER_URL: url },
  });

  // nitpick 2: spawn falho do Electron não pode derrubar o orquestrador sem
  // sinalizar nem deixar o Vite órfão.
  electron.on('error', (err) => {
    console.error(`[dev] electron falhou ao subir: ${err.message}`);
    if (vite.exitCode === null) vite.kill();
    process.exitCode = 1;
  });

  let closing = false;
  const shutdown = (code) => {
    if (closing) return;
    closing = true;
    // nitpick 1: no Windows child.kill() é TerminateProcess e pula o
    // before-quit do Electron — o dispose do mpv é melhor esforço aqui; o
    // caminho limpo (Ctrl+C → SIGINT → electron.kill após before-quit) é o
    // esperado, este é a contingência.
    if (electron.exitCode === null) electron.kill();
    if (vite.exitCode === null) vite.kill();
    process.exitCode = code;
  };
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  electron.on('exit', (code) => {
    if (vite.exitCode === null) vite.kill();
    process.exitCode = code ?? 0;
  });
  vite.on('exit', (code) => {
    if (!closing && electron.exitCode === null) electron.kill();
    if (!closing) process.exitCode = code ?? 0;
  });
}

main().catch((err) => {
  console.error(`[dev] ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});