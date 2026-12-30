import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App.js';
import { createMockBridge } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';
import { triggerResizeObservers } from './setup.js';
import { PLAYER_WIDTH_STORAGE_KEY } from '../hooks/usePlayerWidth.js';
import { readFileSync } from 'node:fs';

/** Conteúdo real do styles.css (cwd do vitest = raiz do pacote frontend). */
const stylesCss = readFileSync('src/styles.css', 'utf8');

beforeEach(() => {
  resetBridgeForTests();
  window.localStorage.clear();
});

afterEach(() => {
  // Restaura o innerWidth padrão do jsdom entre testes.
  setInnerWidth(1024);
});

/** jsdom: controla window.innerWidth para exercitar o máximo efetivo da coluna. */
function setInnerWidth(px: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: px });
}

async function setup() {
  window.iptvApi = createMockBridge({ engineAvailable: true });
  const user = userEvent.setup();
  render(<App />);
  const [row] = await screen.findAllByTestId('catalog-row');
  return { user, row: row! };
}

/** Toca o primeiro item pelo botão ▶ da linha e aguarda o status 'playing'. */
async function playFirst(user: ReturnType<typeof userEvent.setup>, row: HTMLElement): Promise<void> {
  await user.click(within(row).getByTestId('row-play-btn'));
  await waitFor(() => {
    expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
  });
}

/** Tira o foco do elemento ativo para o atalho global não ser absorvido por um botão. */
function blurActive(): void {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

/** No Teatro o catálogo fica oculto (não desmontado): todas as linhas Some visíveis. */
function expectHiddenCatalog(): void {
  const rows = screen.getAllByTestId('catalog-row');
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row).not.toBeVisible();
  }
}

describe('reprodução em 1 ação', () => {
  it('duplo clique na linha reproduz imediatamente', async () => {
    const { user, row } = await setup();
    await user.dblClick(row);
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
    });
  });

  it('Enter no item selecionado reproduz imediatamente', async () => {
    const { user, row } = await setup();
    await user.click(row); // seleção simples continua selecionando
    expect(row).toHaveAttribute('aria-pressed', 'true');
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
    });
  });

  it('botão discreto ▶ da linha inicia a reprodução em 1 clique', async () => {
    const { user, row } = await setup();
    await playFirst(user, row);
    expect(within(row).getByTestId('row-play-btn')).toBeInTheDocument();
  });

  it('clique simples continua apenas selecionando (não reproduz)', async () => {
    const { user, row } = await setup();
    await user.click(row);
    expect(row).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('player-status')).toHaveTextContent('Pronto');
  });

  it('duplo clique no título da linha reproduz imediatamente', async () => {
    const { user, row } = await setup();
    // O alvo do duplo clique é o span do título, não a própria div da linha.
    const title = row.querySelector('.item-title')!;
    await user.dblClick(title);
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
    });
  });

  it('duplo clique nos botões internos da linha não dispara a reprodução da linha', async () => {
    const { user, row } = await setup();
    // Duplo clique no ▶ toca uma vez (o próprio botão fica com o clique).
    await user.dblClick(within(row).getByTestId('row-play-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
    });
    // Duplo clique na ☆ favorita em vez de tocar: o botão interno fica com a tecla.
    const fav = within(row).getByRole('button', { name: /favoritos/ });
    await user.dblClick(fav);
    expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
    // Dois toggles no ☆: o estado favorito volta ao original.
    expect(fav).toHaveAttribute('aria-pressed', 'false');
  });

  it('Enter na ☆ favorita em vez de tocar', async () => {
    const { user, row } = await setup();
    const fav = within(row).getByRole('button', { name: /favoritos/ });
    fav.focus();
    await user.keyboard('{Enter}');
    expect(fav).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('player-status')).toHaveTextContent('Pronto');
  });
});

describe('atalhos de teclado globais', () => {
  it('Espaço pausa e retoma a mídia ativa', async () => {
    const { user, row } = await setup();
    await playFirst(user, row);
    blurActive();

    await user.keyboard(' ');
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Pausado');
    });

    await user.keyboard(' ');
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
    });
  });

  it('Espaço pausa com foco na linha: Enter reproduz → Espaço pausa (sem blur)', async () => {
    const { user, row } = await setup();
    await user.click(row); // seleciona, foco na linha
    await user.keyboard('{Enter}'); // reproduz em 1 ação, foco continua na linha
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
    });

    await user.keyboard(' '); // Espaço na linha focada pausa a mídia ativa
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Pausado');
    });
  });

  it('Espaço pausa com foco no botão ▶ da linha', async () => {
    const { user, row } = await setup();
    await playFirst(user, row); // foco fica no botão ▶
    expect(document.activeElement).toBe(within(row).getByTestId('row-play-btn'));

    await user.keyboard(' ');
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Pausado');
    });
  });

  it('M alterna mudo', async () => {
    const { user, row } = await setup();
    await playFirst(user, row);
    blurActive();

    await user.keyboard('m');
    await waitFor(() => {
      expect(screen.getByTestId('mute-toggle')).toHaveAttribute('aria-pressed', 'true');
    });

    await user.keyboard('m');
    await waitFor(() => {
      expect(screen.getByTestId('mute-toggle')).toHaveAttribute('aria-pressed', 'false');
    });
  });

  it('F alterna tela cheia com mídia ativa (e a barra do painel some)', async () => {
    const { user, row } = await setup();
    await playFirst(user, row);
    blurActive();

    await user.keyboard('f');
    await waitFor(() => {
      expect(document.fullscreenElement).toBe(screen.getByTestId('player-stage'));
    });
    // Em tela cheia a barra do painel fica oculta (a Overlay cobre o vídeo).
    expect(screen.queryByTestId('player-controls')).not.toBeInTheDocument();
    expect(screen.queryByTestId('player-status-row')).not.toBeInTheDocument();

    await user.keyboard('f');
    await waitFor(() => {
      expect(document.fullscreenElement).toBeNull();
    });
    await waitFor(() => {
      expect(screen.getByTestId('player-controls')).toBeInTheDocument();
    });
  });

  it('←/→ retrocede/avança 10s quando seekable e ↑/↓ ajusta volume ±5%', async () => {
    const { user, row } = await setup();
    await playFirst(user, row);
    blurActive();

    await user.keyboard('{ArrowRight}');
    await waitFor(() => {
      expect(screen.getByTestId('seek-slider')).toHaveValue('10');
    });

    await user.keyboard('{ArrowLeft}');
    await waitFor(() => {
      expect(screen.getByTestId('seek-slider')).toHaveValue('0');
    });

    await user.keyboard('{ArrowUp}');
    await waitFor(() => {
      expect(screen.getByTestId('volume-slider')).toHaveValue('85');
    });

    await user.keyboard('{ArrowDown}');
    await waitFor(() => {
      expect(screen.getByTestId('volume-slider')).toHaveValue('80');
    });
  });

  it('↑/↓ dentro da lista do catálogo pertencem à rolagem, não ao volume', async () => {
    const { user, row } = await setup();
    await playFirst(user, row);

    const scroller = screen.getByTestId('catalog-scroll');
    row.focus();
    await user.keyboard('{ArrowDown}');
    // O volume não mudou: a tecla ficou na lista virtualizada.
    expect(screen.getByTestId('volume-slider')).toHaveValue('80');
    expect(scroller).toHaveAttribute('data-testid', 'catalog-scroll');
  });

  it('T alterna o Modo Teatro (recolhe catálogo e restaura)', async () => {
    const { user, row } = await setup();
    // Com mídia ativa a barra do painel fica oculta no Teatro (a Overlay cobre
    // o vídeo); sem mídia a barra permanece (B4 rodada 1).
    await playFirst(user, row);
    blurActive();

    await user.keyboard('t');
    expectHiddenCatalog();
    expect(document.querySelector('.app-shell')).toHaveClass('theater');
    // No Teatro a barra do painel fica oculta (a Overlay cobre o vídeo) — o
    // botão Expandir/Reduzir some do DOM; sair é pelo atalho T ou pela
    // barra da Overlay.
    expect(screen.queryByTestId('theater-btn')).not.toBeInTheDocument();

    await user.keyboard('t');
    expect(screen.getAllByTestId('catalog-row')[0]).toBeVisible();
    expect(document.querySelector('.app-shell')).not.toHaveClass('theater');
  });

  it('nunca dispara com foco em input (busca do catálogo)', async () => {
    const { user, row } = await setup();
    await playFirst(user, row);

    const search = screen.getByLabelText('Buscar no catálogo');
    await user.click(search);
    await user.keyboard('m');
    // O 'm' foi digitado no campo; o mudo não mudou.
    expect(screen.getByTestId('mute-toggle')).not.toBeChecked();

    await user.keyboard(' ');
    // Espaço virou caractere do campo; a mídia continua tocando.
    expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
    expect(search).toHaveValue('m ');
  });

  it('sem mídia ativa, Espaço/F/M não têm efeito', async () => {
    const { user } = await setup();
    blurActive();

    await user.keyboard(' ');
    await user.keyboard('f');
    await user.keyboard('m');
    expect(screen.getByTestId('fullscreen-btn')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('mute-toggle')).not.toBeChecked();
    expect(screen.getByTestId('player-status')).toHaveTextContent('Pronto');
  });
});

describe('divisor arrastável (largura do player)', () => {
  it('largura inicial confortável (440px) na coluna do player', async () => {
    await setup();
    const shell = document.querySelector<HTMLElement>('.app-shell');
    expect(shell!.style.gridTemplateColumns).toContain('440px');
  });

  it('arraste persiste a largura em localStorage e atualiza o grid ao vivo', async () => {
    setInnerWidth(1280); // máximo efetivo = min(720, 1280-546) = 720
    await setup();
    const handle = screen.getByTestId('resize-handle');
    // jsdom: shell mede 900px de largura (stub de getBoundingClientRect).
    // largura = 900 - clientX - 6 (divisor).
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 460 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 400 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 400 });

    await waitFor(() => {
      expect(window.localStorage.getItem(PLAYER_WIDTH_STORAGE_KEY)).toBe('494');
    });
    expect(document.querySelector<HTMLElement>('.app-shell')!.style.gridTemplateColumns).toContain('494px');
  });

  it('limites min/max seguros: valores fora da faixa são contidos', async () => {
    setInnerWidth(1280); // máximo efetivo = 720
    await setup();
    const handle = screen.getByTestId('resize-handle');

    // 900 - 890 - 6 = 4 → contido no mínimo (320).
    fireEvent.pointerDown(handle, { pointerId: 2, clientX: 890 });
    fireEvent.pointerUp(handle, { pointerId: 2, clientX: 890 });
    await waitFor(() => {
      expect(window.localStorage.getItem(PLAYER_WIDTH_STORAGE_KEY)).toBe('320');
    });

    // 900 - 100 - 6 = 794 → contido no máximo (720).
    fireEvent.pointerDown(handle, { pointerId: 3, clientX: 100 });
    fireEvent.pointerUp(handle, { pointerId: 3, clientX: 100 });
    await waitFor(() => {
      expect(window.localStorage.getItem(PLAYER_WIDTH_STORAGE_KEY)).toBe('720');
    });
  });

  it('janela mínima (940px): largura persistida é contida pelo máximo efetivo', async () => {
    // Janela no minWidth do backend (940): máximo efetivo = 940-220-6-320 = 394.
    setInnerWidth(940);
    window.localStorage.setItem(PLAYER_WIDTH_STORAGE_KEY, '720');
    await setup();
    const shell = document.querySelector<HTMLElement>('.app-shell');
    // O catálogo (1fr) não colapsa: a coluna do player fica em 394px.
    expect(shell!.style.gridTemplateColumns).toBe('220px 1fr 6px 394px');
  });

  it('resize da janela recalcula o máximo efetivo', async () => {
    setInnerWidth(1280);
    window.localStorage.setItem(PLAYER_WIDTH_STORAGE_KEY, '520');
    await setup();
    expect(document.querySelector<HTMLElement>('.app-shell')!.style.gridTemplateColumns).toContain('520px');

    setInnerWidth(940);
    fireEvent(window, new Event('resize'));
    await waitFor(() => {
      expect(document.querySelector<HTMLElement>('.app-shell')!.style.gridTemplateColumns).toContain('394px');
    });
    // A largura persistida não é apagada: só a largura ao vivo é contida.
    expect(window.localStorage.getItem(PLAYER_WIDTH_STORAGE_KEY)).toBe('520');
  });

  it('setas no divisor ajustam a largura em passos de 16px e persistem', async () => {
    await setup();
    const handle = screen.getByTestId('resize-handle');
    fireEvent.keyDown(handle, { key: 'ArrowLeft' }); // 440 + 16
    await waitFor(() => {
      expect(window.localStorage.getItem(PLAYER_WIDTH_STORAGE_KEY)).toBe('456');
    });
    fireEvent.keyDown(handle, { key: 'ArrowRight' }); // 456 - 16
    await waitFor(() => {
      expect(window.localStorage.getItem(PLAYER_WIDTH_STORAGE_KEY)).toBe('440');
    });
  });

  it('setas no divisor focado com mídia ativa redimensionam sem buscar no vídeo', async () => {
    const { user, row } = await setup();
    await playFirst(user, row); // mídia ativa e seekável
    const handle = screen.getByTestId('resize-handle');
    handle.focus();
    await user.keyboard('{ArrowRight}'); // 440 - 16 = 424
    await waitFor(() => {
      expect(window.localStorage.getItem(PLAYER_WIDTH_STORAGE_KEY)).toBe('424');
    });
    // O seek não foi afetado: o listener em captura ignora o separador.
    expect(screen.getByTestId('seek-slider')).toHaveValue('0');
  });

  it('largura persistida é reaplicada na próxima sessão', async () => {
    setInnerWidth(1280);
    window.localStorage.setItem(PLAYER_WIDTH_STORAGE_KEY, '520');
    await setup();
    expect(document.querySelector<HTMLElement>('.app-shell')!.style.gridTemplateColumns).toContain('520px');
  });

  it('a chave de persistência é m3udeck.playerWidth', () => {
    // Literal verificado no disco: trocar a chave depois do release apagaria
    // a largura salva dos usuários.
    expect(PLAYER_WIDTH_STORAGE_KEY).toBe('m3udeck.playerWidth');
  });

  it('separador expõe aria-valuenow/min/max', async () => {
    await setup();
    const handle = screen.getByTestId('resize-handle');
    expect(handle).toHaveAttribute('aria-valuemin', '320');
    expect(handle).toHaveAttribute('aria-valuemax', '478'); // 1024 - 220 - 6 - 320
    expect(handle).toHaveAttribute('aria-valuenow', '440');
  });
});

describe('Modo Teatro e bounds do mpv', () => {
  it('a regra global [hidden] vence o display:flex de autor no Electron', () => {
    // .sidebar/.app-main têm display:flex de autor, que vence o [hidden] do
    // user agent; sem esta regra o Teatro não esconde nada no Chromium.
    expect(stylesCss).toMatch(/\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
  });

  it('botão Expandir recolhe o catálogo e o vídeo ocupa a área principal', async () => {
    const { user, row } = await setup();
    // Com mídia ativa a barra do painel fica oculta no Teatro (a Overlay cobre
    // o vídeo); sem mídia a barra permanece (B4 rodada 1).
    await playFirst(user, row);
    await user.click(screen.getByTestId('theater-btn'));

    expectHiddenCatalog();
    const sidebar = document.querySelector('.sidebar')!;
    expect(sidebar).toHaveAttribute('hidden');
    expect(sidebar).not.toBeVisible();
    expect(screen.getByTestId('resize-handle')).not.toBeVisible();
    expect(document.querySelector('.app-shell')).toHaveClass('theater');
    // No Teatro a barra do painel fica oculta — o botão some do DOM; sair é
    // pelo atalho T (ou pela barra da Overlay, que não existe neste DOM).
    expect(screen.queryByTestId('theater-btn')).not.toBeInTheDocument();

    blurActive();
    await user.keyboard('t');
    expect(screen.getAllByTestId('catalog-row')[0]).toBeVisible();
    expect(screen.getByTestId('theater-btn')).toHaveAttribute('aria-label', 'Ativar modo teatro');
  });

  it('Teatro preserva busca/filtro do catálogo ao sair', async () => {
    const { user } = await setup();
    const search = screen.getByLabelText('Buscar no catálogo');
    await user.type(search, 'canal');

    await user.click(screen.getByTestId('theater-btn'));
    expect(search).not.toBeVisible();
    blurActive();
    await user.keyboard('t');

    // O estado do catálogo (busca digitada) sobreviveu ao Teatro.
    expect(search).toBeVisible();
    expect(search).toHaveValue('canal');
  });

  it('o bounds do viewport acompanha o resize no Modo Teatro', async () => {
    const listener = vi.fn();
    window.iptvApi = createMockBridge({ engineAvailable: true, viewportListener: listener });
    const user = userEvent.setup();
    render(<App />);
    const [row] = await screen.findAllByTestId('catalog-row');
    await waitFor(() => {
      expect(listener).toHaveBeenCalled();
    });
    // Mídia ativa: a viewport fica visível (sem mídia o placeholder envia
    // visible: false e o bounds ainda acompanha o tamanho).
    await playFirst(user, row!);

    // Simula a viewport maior no Modo Teatro (jsdom não tem layout real).
    const viewport = screen.getByTestId('player-viewport');
    viewport.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 1280,
        height: 720,
        right: 1280,
        bottom: 720,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    await user.click(screen.getByTestId('theater-btn'));
    triggerResizeObservers();

    await waitFor(() => {
      expect(listener).toHaveBeenLastCalledWith(
        expect.objectContaining({ width: 1280, height: 720, visible: true }),
      );
    });
  });
});

describe('M5-D — Modo Teatro 100% altura e HUD compacto', () => {
  /** Corpo da primeira regra do seletor no styles.css real. */
  function ruleBody(selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = stylesCss.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 's'));
    return match?.[1] ?? '';
  }

  it('wrapper .app-body em coluna flex: banner fora do grid, shell toma a altura', () => {
    expect(ruleBody('.app-body')).toMatch(/display:\s*flex/);
    expect(ruleBody('.app-body')).toMatch(/flex-direction:\s*column/);
    expect(ruleBody('.app-body')).toMatch(/height:\s*100%/);
    // O grid não reserva mais linha auto para o banner: linha única 1fr.
    expect(ruleBody('.app-shell')).toMatch(/grid-template-rows:\s*minmax\(0,\s*1fr\)/);
    expect(ruleBody('.app-shell')).toMatch(/flex:\s*1 1 auto/);
    expect(ruleBody('.app-shell')).toMatch(/min-height:\s*0/);
    expect(stylesCss).not.toMatch(/grid-template-rows:\s*auto\s+1fr/);
  });

  it('sem banner de update, .app-body tem apenas o .app-shell (sem faixa vazia)', async () => {
    // Mock padrão: sem atualização disponível → UpdateBanner renderiza null.
    render(<App />);
    await screen.findAllByTestId('catalog-row');
    const body = document.querySelector('.app-body')!;
    expect(body.children).toHaveLength(1);
    expect(body.firstElementChild!.className).toContain('app-shell');
  });

  it('com banner, ele é irmão anterior do grid (não reserva linha no shell)', async () => {
    window.iptvApi = createMockBridge({ engineAvailable: true, updateAvailable: true });
    render(<App />);
    const banner = await screen.findByTestId('update-banner');
    const body = document.querySelector('.app-body')!;
    expect(body.children).toHaveLength(2);
    expect(body.firstElementChild).toBe(banner);
    expect(body.lastElementChild!.className).toContain('app-shell');
  });

  it('teatro sem banner: o painel é o único filho visível do grid e ocupa a linha 1fr', async () => {
    const { user } = await setup();
    await user.click(screen.getByTestId('theater-btn'));
    const shell = document.querySelector('.app-shell')!;
    expect(shell).toHaveClass('theater');
    // Sidebar/catálogo/divisor ocultos; o player é o único filho visível.
    expect(document.querySelector('.sidebar')).not.toBeVisible();
    expect(document.querySelector('.app-main')).not.toBeVisible();
    expect(screen.getByTestId('resize-handle')).not.toBeVisible();
    expect(document.querySelector('.player-panel')).toBeVisible();
    // No Teatro o grid tem uma coluna só: o painel ocupa 100% da largura/altura.
    expect(shell).not.toHaveStyle('display: none');
    expect(ruleBody('.app-shell.theater')).toMatch(/grid-template-columns:\s*1fr/);
  });

  it('vídeo do teatro: flex 1 com min-height 0 (~80–85% da altura, sem piso de 320px)', () => {
    // Há duas regras .theater para a viewport (order e dimensão): exige a de
    // dimensão (a que contém flex) e garante que o piso antigo sumiu —
    // escopo: só as regras da viewport do teatro (outra regra qualquer
    // usando 320px não pode quebrar esta asserção).
    expect(stylesCss).toMatch(/\.player-panel\.theater \.player-viewport\s*\{[^}]*flex:\s*1 1 auto[^}]*\}/s);
    expect(stylesCss).toMatch(/\.player-panel\.theater \.player-viewport\s*\{[^}]*min-height:\s*0[^}]*\}/s);
    const theaterViewportRules =
      stylesCss.match(/\.player-panel\.theater \.player-viewport\s*\{[^}]*\}/gs) ?? [];
    expect(theaterViewportRules.length).toBeGreaterThan(0);
    for (const rule of theaterViewportRules) {
      expect(rule).not.toMatch(/min-height:\s*320px/);
    }
  });

  it('No Teatro a barra do painel fica oculta — a Overlay cobre o vídeo', async () => {
    const { user, row } = await setup();
    // A barra só some com mídia ativa (a Overlay existe apenas então); sem
    // mídia os controles do painel permanecem (B4 rodada 1).
    await playFirst(user, row);
    await user.click(screen.getByTestId('theater-btn'));
    // O wrapper .player-hud continua no DOM, mas sem conteúdo: controles,
    // seek e status só existem fora do Teatro/Tela Cheia (a barra cheia é a
    // da janela Overlay sobre o vídeo — sem duplicar barra embaixo).
    expect(screen.getByTestId('player-hud')).toBeInTheDocument();
    expect(screen.queryByTestId('player-controls')).not.toBeInTheDocument();
    expect(screen.queryByTestId('volume-slider')).not.toBeInTheDocument();
    expect(screen.queryByTestId('player-status-row')).not.toBeInTheDocument();
  });

  it('HUD do teatro compacto e centralizado: botões não esticam, volume limitado', () => {
    // Reposicionado logo abaixo do viewport: header 0, viewport 1, HUD 3.
    // (Cada seletor tem mais de uma regra no arquivo; exige a que contém order.)
    expect(stylesCss).toMatch(/\.player-panel\.theater \.player-viewport\s*\{[^}]*order:\s*1[^}]*\}/s);
    expect(stylesCss).toMatch(/\.player-panel\.theater \.player-hud\s*\{[^}]*order:\s*3[^}]*\}/s);
    // Centralizado com largura limitada (não estica em ultrawide/QHD).
    expect(stylesCss).toMatch(/\.player-panel\.theater \.player-hud\s*\{[^}]*align-self:\s*center/s);
    expect(stylesCss).toMatch(/\.player-panel\.theater \.player-hud\s*\{[^}]*width:\s*min\(960px, 100%\)/s);
    // Centralização do teatro vale para a barra do painel (no Teatro ela está
    // oculta — a regra vale para a reexibição futura e não vaza para outras
    // barras: não existe mais .player-controls-hud no DOM).
    expect(ruleBody('.player-panel.theater .player-controls')).toMatch(/justify-content:\s*center/);
    // Grupo direito volta ao fluxo normal no Teatro (sem margin-left auto).
    expect(ruleBody('.player-panel.theater .player-controls .controls-right')).toMatch(/margin-left:\s*0/);
    // Volume compacto ao lado do mudo (slider limitado, sem popover).
    expect(stylesCss).toMatch(/\.volume-group input\[type='range'\]\s*\{[^}]*width:\s*96px/s);
  });

  it('HUD fora do Teatro: regra base em coluna flex com gap 14px (não perde o espaçamento do painel)', () => {
    // O gap:14px do .player-panel só alcança filhos diretos; o wrapper
    // .player-hud precisa reproduzir o espaçamento entre os blocos. A regra
    // base é âncora de linha (a primeira regra .player-hud do arquivo); o
    // bloco theater mantém gap:10px por maior especificidade.
    const base = stylesCss.match(/^\.player-hud\s*\{([^}]*)\}/m)?.[1] ?? '';
    expect(base).toMatch(/display:\s*flex/);
    expect(base).toMatch(/flex-direction:\s*column/);
    expect(base).toMatch(/gap:\s*14px/);
    expect(stylesCss).toMatch(/\.player-panel\.theater \.player-hud\s*\{[^}]*gap:\s*10px/s);
  });
});

describe('Overlay HUD — regressões da rodada 1 (review)', () => {
  /** Corpo da primeira regra do seletor no styles.css real. */
  function ruleBody(selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = stylesCss.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 's'));
    return match?.[1] ?? '';
  }

  it('B1: menu de faixas da overlay com flex-shrink: 0 nos filhos (lista rola, itens não esmagam)', () => {
    // Em flex-column o excedente é resolvido por flex-shrink dos filhos; como
    // os botões têm overflow: hidden, seu min-height: auto resolve para 0 e
    // eles encolhem até só padding+borda em vez de a lista rolar sob o teto.
    expect(ruleBody('.tracks-menu.tracks-menu-up > *')).toMatch(/flex-shrink:\s*0/);
    // O teto de altura e o overflow continuam na regra do popover.
    expect(ruleBody('.tracks-menu-up')).toMatch(/max-height:\s*min\(40vh,\s*360px\)/);
    expect(ruleBody('.tracks-menu-up')).toMatch(/overflow-y:\s*auto/);
  });

  it('B3: view da overlay com html/body/#root transparentes (o vídeo aparece atrás do HUD)', () => {
    expect(stylesCss).toMatch(
      /html\.overlay-view,\s*html\.overlay-view body,\s*html\.overlay-view #root\s*\{[^}]*background:\s*transparent/,
    );
    // O fundo opaco padrão continua existindo para a janela principal.
    expect(ruleBody('body')).toMatch(/background:\s*var\(--bg\)/);
  });

  it('B6: popover de volume com ponte de hover no vão e visibility só desliga após o fade', () => {
    // Ponte: cobre o vão de 8px entre o grupo e o popover — o cursor ao subir
    // do botão permanece no :hover do grupo e alcança o slider.
    const bridge = ruleBody('.volume-group-overlay::before');
    expect(bridge).toMatch(/bottom:\s*100%/);
    expect(bridge).toMatch(/height:\s*10px/);
    // A visibility só desliga depois do fade-out (sem transição ela cortava o
    // popover no meio do fade ao sair do hover).
    expect(ruleBody('.volume-popover-up')).toMatch(/visibility 0s linear 150ms/);
  });
});