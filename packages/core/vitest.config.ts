import { defineConfig } from 'vitest/config';

// Testes do core: 100% independentes de Electron (nenhum import de `electron`
// no package). --expose-gc nos workers: as asserções de heap dos testes de
// escala fazem gc() antes de medir, ficando determinísticas. (Vitest 4+:
// execArgv é top-level em test.)
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    testTimeout: 20000,
    execArgv: ['--expose-gc'],
  },
});
