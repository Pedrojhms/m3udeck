import { defineConfig } from 'vitest/config';
import ts from 'typescript';

// O preload é .cts (o tsc o emite como CommonJS), mas o parser do vite o trata
// como JS puro e quebra no `import type`. Transpilamos o arquivo para ESM/JS
// no transform para que o teste de integração preload↔IPC consiga carregá-lo
// com o `electron` mockado (vi.mock só atua no grafo de módulos do vite).
function preloadCtsAsTs() {
  return {
    name: 'preload-cts-as-ts',
    transform(code: string, id: string) {
      if (!id.replace(/\\/g, '/').endsWith('/preload.cts')) return null;
      const out = ts.transpileModule(code, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
      });
      return { code: out.outputText, map: null };
    },
  };
}

export default defineConfig({
  plugins: [preloadCtsAsTs()],
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    testTimeout: 20000,
  },
});