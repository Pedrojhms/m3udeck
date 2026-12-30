// stage-app.mjs — monta `release-app/` (diretório `app` do electron-builder,
// ver electron-builder.yml) a partir dos artefatos de build. Card M4-PKG.
//
// Uso: node scripts/release/stage-app.mjs   (após `npm run build`)
//
// Layout gerado (casa com o carregamento do renderer em modo empacotado no
// main.ts: app.getAppPath()/renderer/index.html):
//   release-app/
//     package.json        (name interno "m3udeck", main "dist/main.js",
//                          type "module", deps de produção)
//     dist/               (apps/backend/dist inteiro: main.js, preload.cjs,
//                          catalog.js, player-engine.js, viewport-host.js,
//                          update.js etc.; parser/store/sync/ids vivem em
//                          @m3udeck/core, estagiado em node_modules)
//     renderer/           (apps/frontend/dist — index.html + assets)
//     node_modules/       (deps de produção + transitivas, resolvidas
//                          recursivamente a partir do node_modules raiz)
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..', '..');
const releaseAppDir = path.join(repoRoot, 'release-app');
const nodeModulesDir = path.join(repoRoot, 'node_modules');

const backendDist = path.join(repoRoot, 'apps', 'backend', 'dist');
const frontendDist = path.join(repoRoot, 'apps', 'frontend', 'dist');
const contractsDir = path.join(repoRoot, 'packages', 'contracts');
const coreDir = path.join(repoRoot, 'packages', 'core');
const gatewayDir = path.join(repoRoot, 'packages', 'gateway');

for (const required of [
  path.join(backendDist, 'main.js'),
  path.join(backendDist, 'preload.cjs'),
  path.join(frontendDist, 'index.html'),
  path.join(contractsDir, 'dist', 'index.js'),
  path.join(coreDir, 'dist', 'index.js'),
  path.join(gatewayDir, 'dist', 'index.js'),
]) {
  if (!existsSync(required)) {
    throw new Error(`artefato ausente: ${required} — rode \`npm run build\` antes.`);
  }
}

const readPackage = (dir) => JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
// A versão do package.json raiz define a versão do app, dos artefatos e da
// Release em que o electron-builder publica.
const { version: appVersion } = readPackage(repoRoot);

// Deps de produção do app empacotado. electron-updater é adicionado pelo
// T-REL-BE (serviço de update); enquanto não instalado, o staging avisa e
// segue sem ele (o app local não usa update ainda).
const frontendPkg = readPackage(path.join(repoRoot, 'apps', 'frontend'));
const productionDeps = {
  react: frontendPkg.dependencies.react,
  'react-dom': frontendPkg.dependencies['react-dom'],
  '@tanstack/react-virtual': frontendPkg.dependencies['@tanstack/react-virtual'],
  '@m3udeck/contracts': readPackage(contractsDir).version,
  // O backend empacotado importa @m3udeck/core (parser/store/sync/ids); sem
  // esta entrada o electron-builder não o copia para release-app/node_modules
  // e o instalador falha com ERR_MODULE_NOT_FOUND ao iniciar.
  '@m3udeck/core': readPackage(coreDir).version,
  // main.js empacotado importa gateway-host.js estaticamente → o package
  // inteiro (dist) precisa estar no app; a resolução recursiva puxa
  // express e transitivas a partir do seu package.json.
  '@m3udeck/gateway': readPackage(gatewayDir).version,
};
const optionalDeps = { 'electron-updater': 'latest' };
// electron-builder exige range semver (>=4.0.0) no package.json do app
// empacotado; "latest" é rejeitado. Usa a versão instalada no workspace.
{
  const updaterPkgPath = path.join(nodeModulesDir, 'electron-updater', 'package.json');
  if (existsSync(updaterPkgPath)) {
    optionalDeps['electron-updater'] = `^${JSON.parse(readFileSync(updaterPkgPath, 'utf8')).version}`;
  }
}
// Rede de segurança: dependências transitivas hoisted pelo npm que não são
// deps diretas de nada resolvido acima. A resolução recursiva abaixo já as
// cobre quando o package.json da dependência pai as declara; este liste só
// evita que um package.json ausente as deixe de fora (e avisa se sumirem).
const transitiveDeps = ['scheduler', '@tanstack/virtual-core'];

rmSync(releaseAppDir, { recursive: true, force: true });
mkdirSync(path.join(releaseAppDir, 'dist'), { recursive: true });
mkdirSync(path.join(releaseAppDir, 'renderer'), { recursive: true });
mkdirSync(path.join(releaseAppDir, 'node_modules'), { recursive: true });

// 1. Backend dist inteiro (main.js, preload.cjs, catalog.js, store.js,
//    sync.js, player-engine.js, viewport-host.js, update.js, parser/*.js…).
//    Exclui ruído de build: *.test.js, *.d.ts, *.map — o main.js empacotado
//    só importa os .js de produção; qualquer outro arquivo causaria
//    ERR_MODULE_NOT_FOUND no .exe se esquecido.
function copyBackendDist(srcDir, destDir) {
  for (const entry of readdirSync(srcDir)) {
    const src = path.join(srcDir, entry);
    const dest = path.join(destDir, entry);
    if (statSync(src).isDirectory()) {
      mkdirSync(dest, { recursive: true });
      copyBackendDist(src, dest);
      continue;
    }
    if (/\.(test\.js|d\.ts|map)$/.test(entry)) continue;
    cpSync(src, dest);
  }
}
copyBackendDist(backendDist, path.join(releaseAppDir, 'dist'));

// 2. Renderer (Vite) inteiro.
// Guarda determinística: o renderer é carregado via file:/// (win.loadFile),
// então caminhos absolutos "/assets/..." quebrariam o bundle (tela escura).
// Falha o build se o index.html sair com src/href absolutos.
{
  const indexHtml = readFileSync(path.join(frontendDist, 'index.html'), 'utf8');
  if (/src="\/assets\/|href="\/assets\//.test(indexHtml)) {
    throw new Error(
      'renderer/index.html com caminhos absolutos de assets — espera-se base: "./" no vite.config.ts (caminhos ./assets/...).',
    );
  }
}
cpSync(frontendDist, path.join(releaseAppDir, 'renderer'), { recursive: true });

// 3. node_modules de produção, com resolução recursiva de dependências.
//    Cada pacote estagiado lê o próprio package.json no node_modules raiz e
//    estagia suas `dependencies` (nunca devDependencies), recursivamente.
//    electron-updater puxa builder-util-runtime, js-yaml, semver, lazy-val,
//    fs-extra, debug etc. sem lista manual.
const stagedDependencies = { ...productionDeps };
const stagedNames = new Set();

function resolvePackageDir(name, fromDir) {
  const inRoot = path.join(nodeModulesDir, ...name.split('/'));
  if (existsSync(inRoot)) return inRoot;
  if (fromDir !== null) {
    const inParent = path.join(fromDir, 'node_modules', ...name.split('/'));
    if (existsSync(inParent)) return inParent;
  }
  return null;
}

function stageDependency(name, version, fromDir = null) {
  if (stagedNames.has(name)) return true;
  const source = resolvePackageDir(name, fromDir);
  if (source === null) return false;
  stagedNames.add(name);
  cpSync(source, path.join(releaseAppDir, 'node_modules', ...name.split('/')), {
    recursive: true,
    // @m3udeck/contracts é symlink de workspace: copia o conteúdo real.
    dereference: true,
  });
  // Resolución recursiva: dependências diretas do pacote estagiado.
  const pkgPath = path.join(source, 'package.json');
  if (existsSync(pkgPath)) {
    const deps = JSON.parse(readFileSync(pkgPath, 'utf8')).dependencies ?? {};
    for (const [depName, depVersion] of Object.entries(deps)) {
      if (!stageDependency(depName, depVersion, source)) {
        console.warn(`[stage-app] AVISO: dependência transitiva ausente: ${depName} (de ${name})`);
      }
    }
  }
  console.log(`[stage-app] dependência ${name}@${version} estagiada`);
  return true;
}

for (const [name, version] of Object.entries(productionDeps)) {
  if (!stageDependency(name, version)) {
    throw new Error(`dependência de produção ausente em node_modules: ${name}`);
  }
}
for (const name of transitiveDeps) {
  if (!stageDependency(name, 'transitive')) {
    console.warn(`[stage-app] AVISO: dependência transitiva ausente: ${name}`);
  }
}
for (const [name, version] of Object.entries(optionalDeps)) {
  if (stageDependency(name, version)) {
    stagedDependencies[name] = version;
  } else {
    console.warn(
      `[stage-app] AVISO: ${name} não está instalado (T-REL-BE ainda não adicionou) — staging segue sem ele.`,
    );
  }
}

// 4. package.json do app empacotado (name interno; o nome público vem do
//    electron-builder.yml: productName M3UDeck).
const appPackage = {
  name: 'm3udeck',
  version: appVersion,
  private: true,
  description: 'Aplicativo desktop Windows (Electron + React + mpv) para leitura e reprodução de playlists M3U/M3U8',
  author: 'Pedrojhms',
  type: 'module',
  main: 'dist/main.js',
  dependencies: stagedDependencies,
};
writeFileSync(
  path.join(releaseAppDir, 'package.json'),
  `${JSON.stringify(appPackage, null, 2)}\n`,
);

console.log(`[stage-app] release-app/ montado em ${releaseAppDir}`);