import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { OverlayApp } from './components/OverlayApp.js';
import { getBridge } from './api/bridge.js';
import './styles.css';

const container = document.getElementById('root');
if (!container) throw new Error('Elemento #root não encontrado no index.html');

// Janela Overlay HUD (PLAYER-OVERLAY-FE): o Main cria uma janela com fundo
// transparente sobre o viewport do mpv (a janela em si não é click-through)
// carregando o MESMO bundle com `?view=overlay`. Sem o parâmetro, a view é o
// App normal. A classe no documentElement desliga o fundo opaco de
// html/body/#root para o vídeo aparecer atrás do HUD.
const isOverlayView = new URLSearchParams(window.location.search).get('view') === 'overlay';
if (isOverlayView) document.documentElement.classList.add('overlay-view');

/** View da Overlay: mesmo bridge do App (bridge real ou mock de dev). */
function OverlayRoot() {
  const bridge = getBridge();
  return <OverlayApp bridge={bridge} />;
}

createRoot(container).render(
  <StrictMode>{isOverlayView ? <OverlayRoot /> : <App />}</StrictMode>,
);