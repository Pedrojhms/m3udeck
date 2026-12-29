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
//     dist/main.js        (apps/backend/dist)
//     dist/preload.cjs    (apps/backend/dist)
//     renderer/           (apps/frontend/dist — index.html + assets)
//     node_modules/       (apenas as deps de produção, copiadas do workspace)
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..', '..');
const releaseAppDir = path.join(repoRoot, 'release-app');
const nodeModulesDir = path.join(repoRoot, 'node_modules');

const backendDist = path.join(repoRoot, 'apps', 'backend', 'dist');
const frontendDist = path.join(repoRoot, 'apps', 'frontend', 'dist');
const contractsDir = path.join(repoRoot, 'packages', 'contracts');

for (const required of [
  path.join(backendDist, 'main.js'),
  path.join(backendDist, 'preload.cjs'),
  path.join(frontendDist, 'index.html'),
  path.join(contractsDir, 'dist', 'index.js'),
]) {
  if (!existsSync(required)) {
    throw new Error(`artefato ausente: ${required} — rode \`npm run build\` antes.`);
  }
}

// Deps de produção do app empacotado. electron-updater é adicionado pelo
// T-REL-BE (serviço de update); enquanto não instalado, o staging avisa e
// segue sem ele (o app local não usa update ainda).
const frontendPkg = JSON.parse(
  readFileSync(path.join(repoRoot, 'apps', 'frontend', 'package.json'), 'utf8'),
);
const productionDeps = {
  react: frontendPkg.dependencies.react,
  'react-dom': frontendPkg.dependencies['react-dom'],
  '@tanstack/react-virtual': frontendPkg.dependencies['@tanstack/react-virtual'],
  '@m3udeck/contracts': '0.1.0',
};
const optionalDeps = { 'electron-updater': 'latest' };
// Dependências transitivas hoisted pelo npm (react-dom → scheduler;
// @tanstack/react-virtual → @tanstack/virtual-core). Não vão no package.json
// do app (não são deps diretas), mas precisam estar no node_modules do
// staging para o electron-builder não avisar "cannot find path".
const transitiveDeps = ['scheduler', '@tanstack/virtual-core'];

rmSync(releaseAppDir, { recursive: true, force: true });
mkdirSync(path.join(releaseAppDir, 'dist'), { recursive: true });
mkdirSync(path.join(releaseAppDir, 'renderer'), { recursive: true });
mkdirSync(path.join(releaseAppDir, 'node_modules'), { recursive: true });

// 1. Main + preload do backend.
cpSync(path.join(backendDist, 'main.js'), path.join(releaseAppDir, 'dist', 'main.js'));
cpSync(path.join(backendDist, 'preload.cjs'), path.join(releaseAppDir, 'dist', 'preload.cjs'));

// 2. Renderer (Vite) inteiro.
cpSync(frontendDist, path.join(releaseAppDir, 'renderer'), { recursive: true });

// 3. node_modules de produção.
function stageDependency(name, version) {
  const source = path.join(nodeModulesDir, ...name.split('/'));
  if (!existsSync(source)) return false;
  cpSync(source, path.join(releaseAppDir, 'node_modules', ...name.split('/')), {
    recursive: true,
    // @m3udeck/contracts é symlink de workspace: copia o conteúdo real.
    dereference: true,
  });
  console.log(`[stage-app] dependência ${name}@${version} estagiada`);
  return true;
}

const stagedDependencies = { ...productionDeps };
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
  version: '0.1.0',
  private: true,
  description: 'Aplicativo desktop Windows (Electron + React + mpv) para leitura e reprodução de playlists M3U/M3U8',
  type: 'module',
  main: 'dist/main.js',
  dependencies: stagedDependencies,
};
writeFileSync(
  path.join(releaseAppDir, 'package.json'),
  `${JSON.stringify(appPackage, null, 2)}\n`,
);

console.log(`[stage-app] release-app/ montado em ${releaseAppDir}`);