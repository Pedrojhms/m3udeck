import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// A porta do dev server pode ser fixada via VITE_PORT (ex.: 5174 em worktrees paralelas).
const port = Number(process.env.VITE_PORT ?? 5173);

export default defineConfig({
  plugins: [react()],
  // Caminhos relativos nos assets: sob file:/// (win.loadFile no app.asar)
  // caminhos absolutos "/assets/..." resolvem para a raiz do disco e a
  // interface React não carrega (tela escura). Vale para dev e empacotado.
  base: './',
  server: {
    port,
    strictPort: false,
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    restoreMocks: true,
  },
});