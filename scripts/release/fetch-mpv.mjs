// fetch-mpv.mjs — baixa o mpv fixado (shinchiro/mpv-winbuild-cmake) para
// resources/bin/mpv/ com verificação SHA-256 obrigatória (card M4-PKG).
//
// Uso: node scripts/release/fetch-mpv.mjs
// Idempotente: se todos os arquivos do manifesto já existirem com o hash
// correto, nada é baixado. O extraResources do electron-builder.yml copia
// resources/bin/mpv/ para <resources>/mpv/ no app empacotado.
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..', '..');
const manifest = JSON.parse(
  readFileSync(path.join(scriptDir, 'mpv-manifest.json'), 'utf8'),
);
const mpv = manifest.mpv;
const destDir = path.join(repoRoot, 'resources', 'bin', 'mpv');

function sha256File(filePath) {
  const hash = createHash('sha256');
  const buffer = readFileSync(filePath);
  hash.update(buffer);
  return hash.digest('hex');
}

function find7z() {
  const candidates = [
    '7z',
    'C:/Program Files/7-Zip/7z.exe',
    'C:/Program Files (x86)/7-Zip/7z.exe',
  ];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-h'], { stdio: 'ignore', shell: false });
    if (probe.error === undefined) return candidate;
  }
  throw new Error('7-Zip não encontrado (instale 7zip.7zip ou adicione 7z ao PATH).');
}

// 1. Verificação rápida: tudo já presente e com hash correto?
const allPresent = Object.entries(mpv.files).every(([name, expected]) => {
  const filePath = path.join(destDir, name);
  return existsSync(filePath) && sha256File(filePath) === expected;
});
if (allPresent) {
  console.log(`[fetch-mpv] mpv ${mpv.version} já presente em resources/bin/mpv/ — nada a fazer.`);
  process.exit(0);
}

// 2. Download do arquivo (cache em scratch para reexecuções).
mkdirSync(destDir, { recursive: true });
const cacheDir = path.join(repoRoot, 'node_modules', '.cache', 'fetch-mpv');
mkdirSync(cacheDir, { recursive: true });
const archivePath = path.join(cacheDir, mpv.archive);
if (!existsSync(archivePath) || sha256File(archivePath) !== mpv.archiveSha256) {
  console.log(`[fetch-mpv] baixando ${mpv.url}`);
  const response = await fetch(mpv.url);
  if (!response.ok) {
    throw new Error(`download falhou: HTTP ${response.status} ${response.statusText}`);
  }
  writeFileSync(archivePath, Buffer.from(await response.arrayBuffer()));
  const archiveHash = sha256File(archivePath);
  if (archiveHash !== mpv.archiveSha256) {
    rmSync(archivePath, { force: true });
    throw new Error(
      `SHA-256 do arquivo não confere: esperado ${mpv.archiveSha256}, obtido ${archiveHash}`,
    );
  }
} else {
  console.log('[fetch-mpv] arquivo já em cache com hash correto.');
}

// 3. Extração: apenas os arquivos listados no manifesto.
const sevenZip = find7z();
const extractDir = path.join(cacheDir, 'extracted');
rmSync(extractDir, { recursive: true, force: true });
mkdirSync(extractDir, { recursive: true });
const result = spawnSync(
  sevenZip,
  ['x', '-y', `-o${extractDir}`, archivePath, ...Object.keys(mpv.files)],
  { stdio: 'inherit', shell: false },
);
if (result.status !== 0) {
  throw new Error(`extração 7z falhou (exit ${result.status})`);
}

// 4. Cópia + verificação SHA-256 obrigatória de cada binário.
for (const [name, expected] of Object.entries(mpv.files)) {
  const source = path.join(extractDir, name);
  if (!existsSync(source)) {
    throw new Error(`arquivo '${name}' ausente do arquivo extraído`);
  }
  const actual = sha256File(source);
  if (actual !== expected) {
    throw new Error(
      `SHA-256 de '${name}' não confere: esperado ${expected}, obtido ${actual}`,
    );
  }
  const target = path.join(destDir, name);
  if (existsSync(target)) rmSync(target, { force: true });
  copyFileSync(source, target);
  console.log(`[fetch-mpv] ${name} OK (${statSync(target).size} bytes)`);
}

rmSync(extractDir, { recursive: true, force: true });
console.log(`[fetch-mpv] mpv ${mpv.version} instalado em resources/bin/mpv/.`);