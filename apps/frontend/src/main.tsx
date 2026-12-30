import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { OverlayApp } from './components/OverlayApp.js';
import { getBridge } from './api/bridge.js';
import './styles.css';

const container = document.getElementById('root');
if (!container) throw new Error('Elemento #root não encontrado no index.html');

// Janela Overlay HUD (PLAYER-OVERLAY-FE): o Main cria uma janela
// transparente/click-through sobre o viewport do mpv carregando o MESMO
// bundle com `?view=overlay`. Sem o parâmetro, a view é o App normal.
const isOverlayView = new URLSearchParams(window.location.search).get('view') === 'overlay';

/** View da Overlay: mesmo bridge do App (bridge real ou mock de dev). */
function OverlayRoot() {
  const bridge = getBridge();
  return <OverlayApp bridge={bridge} />;
}

createRoot(container).render(
  <StrictMode>{isOverlayView ? <OverlayRoot /> : <App />}</StrictMode>,
);