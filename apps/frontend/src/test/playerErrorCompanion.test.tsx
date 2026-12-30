import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineDiagnostics, MediaItem, PlayerState } from '@m3udeck/contracts';
import { createMockBridge } from '../api/mock.js';
import { PlayerPanel } from '../components/PlayerPanel.js';
import {
  buildDiagnosticReport,
  deriveStreamErrorReason,
  sanitizeUiText,
  summarizeStreamReason,
} from '../lib/streamError.js';

const MOVIE: MediaItem = {
  id: 'movie-1',
  sourceId: 'src-demo',
  title: 'Silenciosa Fronteira',
  streamUrl: 'https://stream.demo.local/movies/1.mp4',
  category: 'movie',
  groupTitle: 'Ação',
  isFavorite: false,
  lastPositionSec: 300,
};

const LIVE: MediaItem = {
  id: 'live-1',
  sourceId: 'src-demo',
  title: 'Canal 1 HD',
  streamUrl: 'https://stream.demo.local/live/1.m3u8',
  category: 'live',
  groupTitle: 'Abertos',
  isFavorite: false,
  lastPositionSec: 300,
};

const DIAGNOSTICS: EngineDiagnostics = {
  available: true,
  binaryPath: 'C:\\Tools\\mpv\\mpv.exe',
  version: 'mpv 0.39.0',
  errorMessage: null,
};

function makeState(overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    status: 'playing',
    currentItemId: MOVIE.id,
    currentTitle: MOVIE.title,
    positionSec: 0,
    durationSec: 3600,
    seekable: true,
    volume: 80,
    muted: false,
    tracks: [],
    errorMessage: null,
    engineBinaryPath: DIAGNOSTICS.binaryPath,
    ...overrides,
  };
}

function renderPanel(
  state: PlayerState,
  selected: MediaItem | null = MOVIE,
  diagnostics: EngineDiagnostics | null = DIAGNOSTICS,
) {
  const bridge = createMockBridge({ engineAvailable: true });
  render(
    <PlayerPanel
      bridge={bridge}
      selected={selected}
      state={state}
      diagnostics={diagnostics}
      onDiagnostics={vi.fn()}
      theater={false}
      onToggleTheater={vi.fn()}
      playSignal={null}
      fullscreenToggleRef={{ current: null }}
    />,
  );
  return bridge;
}

/** Stub de navigator.clipboard.writeText (vi.fn) para os testes do botão de diagnóstico. */
function stubClipboard(impl?: (text: string) => Promise<void>) {
  const fn = vi.fn(impl ?? (async () => undefined));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: fn } });
  return fn;
}

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard');
});

describe('indicador de reconexão (reconnectAttempt)', () => {
  it('reconnectAttempt > 0 mostra "Reconectando… (tentativa n/3)"', () => {
    renderPanel(makeState({ status: 'buffering', reconnectAttempt: 2 }));
    expect(screen.getByTestId('player-reconnect')).toHaveTextContent(
      'Reconectando… (tentativa 2/3)',
    );
  });

  it('tentativa 3 mostra o máximo do contrato (3/3)', () => {
    renderPanel(makeState({ status: 'buffering', reconnectAttempt: 3 }));
    expect(screen.getByTestId('player-reconnect')).toHaveTextContent('tentativa 3/3');
  });

  it('reconnectAttempt ausente, null ou 0 não mostra o indicador', () => {
    renderPanel(makeState({ status: 'playing' }));
    expect(screen.queryByTestId('player-reconnect')).not.toBeInTheDocument();
    renderPanel(makeState({ status: 'playing', reconnectAttempt: null }));
    expect(screen.queryByTestId('player-reconnect')).not.toBeInTheDocument();
    renderPanel(makeState({ status: 'playing', reconnectAttempt: 0 }));
    expect(screen.queryByTestId('player-reconnect')).not.toBeInTheDocument();
  });
});

describe('motivo resumido no bloco de erro', () => {
  it('HTTP 404 no errorMessage vira motivo claro', () => {
    renderPanel(makeState({ status: 'error', errorMessage: 'Erro ao reproduzir a mídia: HTTP 404 Not Found' }));
    expect(screen.getByTestId('player-error-message')).toHaveTextContent(
      'Arquivo não encontrado no servidor (HTTP 404)',
    );
  });

  it('HTTP 403 no errorMessage vira motivo claro', () => {
    renderPanel(makeState({ status: 'error', errorMessage: 'Falha: HTTP 403 Forbidden' }));
    expect(screen.getByTestId('player-error-message')).toHaveTextContent(
      'Acesso negado pelo servidor (HTTP 403)',
    );
  });

  it('errorMessage genérico resume logMessages do motor (sem vazar URL)', () => {
    const diagnostics: EngineDiagnostics = {
      ...DIAGNOSTICS,
      logFile: 'C:\\Logs\\mpv.log',
      logMessages: ['[ffmpeg] TCP connection refused while connecting'],
    };
    renderPanel(
      makeState({ status: 'error', errorMessage: 'Erro ao reproduzir a mídia' }),
      MOVIE,
      diagnostics,
    );
    expect(screen.getByTestId('player-error-message')).toHaveTextContent(
      'Conexão recusada pelo servidor do canal',
    );
  });

  it('errorDetails (tentativa atual) tem prioridade sobre logMessages', () => {
    const diagnostics: EngineDiagnostics = {
      ...DIAGNOSTICS,
      logMessages: ['[ffmpeg] connection refused'],
    };
    renderPanel(
      makeState({
        status: 'error',
        errorMessage: 'Erro ao reproduzir a mídia',
        errorDetails: ['[ffmpeg] HTTP error 404 Not Found'],
      }),
      MOVIE,
      diagnostics,
    );
    expect(screen.getByTestId('player-error-message')).toHaveTextContent(
      'Arquivo não encontrado no servidor (HTTP 404)',
    );
  });

  it('mensagem bruta sem padrão conhecido é exibida sanitizada (sem URL/credencial)', () => {
    renderPanel(
      makeState({
        status: 'error',
        errorMessage: 'Falha em https://user:***@stream.demo.local/live/1.m3u8',
      }),
    );
    const message = screen.getByTestId('player-error-message').textContent ?? '';
    expect(message).not.toContain('stream.demo.local');
    expect(message).not.toContain('senha123');
    expect(message).toContain('[url]');
  });

  it('ao entrar em erro, re-solicita diagnostics para atualizar logMessages', async () => {
    const bridge = createMockBridge({ engineAvailable: true });
    const spy = vi.spyOn(bridge.player, 'getDiagnostics');
    render(
      <PlayerPanel
        bridge={bridge}
        selected={MOVIE}
        state={makeState({ status: 'error', errorMessage: 'Falha' })}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater={false}
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />,
    );
    await waitFor(() => {
      expect(spy).toHaveBeenCalled();
    });
  });
});

describe('guarda de startPositionSec em itens live', () => {
  it('item ao vivo não envia startPositionSec mesmo com lastPositionSec', async () => {
    const bridge = renderPanel(makeState({ status: 'idle', currentItemId: null }), LIVE);
    const playSpy = vi.spyOn(bridge.player, 'play');
    const user = userEvent.setup();
    await user.click(screen.getByTestId('play-btn'));
    expect(playSpy).toHaveBeenCalledTimes(1);
    const request = playSpy.mock.calls[0]![0]!;
    expect(request).toMatchObject({ itemId: LIVE.id, category: 'live' });
    expect(request).not.toHaveProperty('startPositionSec');
  });

  it('item VOD com última posição envia startPositionSec', async () => {
    const bridge = renderPanel(makeState({ status: 'idle', currentItemId: null }), MOVIE);
    const playSpy = vi.spyOn(bridge.player, 'play');
    const user = userEvent.setup();
    await user.click(screen.getByTestId('play-btn'));
    expect(playSpy).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: MOVIE.id, startPositionSec: 300 }),
    );
  });
});

describe('bloco "Detalhes técnicos" e copiar diagnóstico', () => {
  it('errorDetails aparece na lista recolhível com o summary correto', () => {
    renderPanel(
      makeState({
        status: 'error',
        errorMessage: 'Falha',
        errorDetails: ['[ffmpeg] HTTP error 404', '[vd] no frame found'],
      }),
    );
    const details = screen.getByTestId('error-details');
    expect(details.tagName).toBe('DETAILS');
    expect(details.querySelector('summary')).toHaveTextContent('Detalhes técnicos');
    const list = screen.getByTestId('error-details-list');
    expect(list.querySelectorAll('li')).toHaveLength(2);
    expect(list).toHaveTextContent('[ffmpeg] HTTP error 404');
  });

  it('sem errorDetails o bloco mostra o aviso de vazio', () => {
    renderPanel(makeState({ status: 'error', errorMessage: 'Falha' }));
    expect(screen.getByTestId('error-details-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('error-details-list')).not.toBeInTheDocument();
  });

  it('"Copiar diagnóstico" grava o relatório no clipboard e confirma', async () => {
    // userEvent.setup() instala o próprio shim de clipboard: o stub precisa
    // ser definido DEPOIS do setup para sobreviver até o clique.
    const user = userEvent.setup();
    const writeText = stubClipboard();
    renderPanel(
      makeState({
        status: 'error',
        errorMessage: 'Falha em https://user:***@stream.demo.local/x.m3u8',
        errorDetails: ['[ffmpeg] EOF'],
      }),
    );
    // O <details> começa fechado: o usuário abre "Detalhes técnicos" antes de copiar.
    await user.click(screen.getByText('Detalhes técnicos'));
    await user.click(screen.getByTestId('copy-diagnostics-btn'));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const report = writeText.mock.calls[0]![0];
    expect(report).toContain('M3UDeck — diagnóstico de reprodução');
    expect(report).toContain('[ffmpeg] EOF');
    // O relatório não vaza URL/credencial.
    expect(report).not.toContain('stream.demo.local');
    expect(report).not.toContain('senha123');
    expect(screen.getByTestId('copy-feedback')).toHaveTextContent('Diagnóstico copiado.');
  });

  it('falha do clipboard mostra feedback de erro', async () => {
    const user = userEvent.setup();
    stubClipboard(async () => {
      throw new Error('permissão negada');
    });
    renderPanel(makeState({ status: 'error', errorMessage: 'Falha' }));
    await user.click(screen.getByText('Detalhes técnicos'));
    await user.click(screen.getByTestId('copy-diagnostics-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('copy-feedback')).toHaveTextContent('Falha ao copiar.');
    });
  });
});

describe('controles de seek ocultos em erro', () => {
  it('status error esconde slider e botões ±10s mesmo com mídia seekável', () => {
    renderPanel(makeState({ status: 'error', errorMessage: 'Falha', seekable: true, durationSec: 3600 }));
    expect(screen.queryByTestId('seek-slider')).not.toBeInTheDocument();
    expect(screen.queryByTestId('seek-back-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('seek-forward-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('retry-btn')).toBeInTheDocument();
  });

  it('controle: playing com mídia seekável mantém os controles de seek', () => {
    renderPanel(makeState({ status: 'playing', seekable: true, durationSec: 3600 }));
    expect(screen.getByTestId('seek-slider')).toBeInTheDocument();
    expect(screen.getByTestId('seek-back-btn')).toBeInTheDocument();
    expect(screen.getByTestId('seek-forward-btn')).toBeInTheDocument();
  });
});

describe('helpers de streamError (unidades)', () => {
  it('sanitizeUiText mascara URL e credencial', () => {
    expect(sanitizeUiText('falha em https://a.b/c d')).toBe('falha em [url] d');
    expect(sanitizeUiText('login user:***@host')).toBe('login [cred]');
  });

  it('summarizeStreamReason varre de trás para frente (última mensagem vence)', () => {
    expect(
      summarizeStreamReason(['[ffmpeg] 404 Not Found', '[vd] connection refused']),
    ).toBe('Conexão recusada pelo servidor do canal');
    expect(summarizeStreamReason(['log sem padrão'])).toBeNull();
  });

  it('deriveStreamErrorReason retorna null sem nenhuma fonte', () => {
    expect(deriveStreamErrorReason({})).toBeNull();
    expect(deriveStreamErrorReason({ errorMessage: null, errorDetails: [], logMessages: [] })).toBeNull();
  });

  it('buildDiagnosticReport inclui status, motivo e seções de log', () => {
    const report = buildDiagnosticReport({
      title: 'Canal 1',
      itemId: 'live-1',
      status: 'error',
      logFile: 'C:\\Logs\\mpv.log',
      errorMessage: 'HTTP 404 Not Found',
      errorDetails: ['[ffmpeg] 404'],
      logMessages: ['[ffmpeg] 404'],
    });
    expect(report).toContain('Status: error');
    expect(report).toContain('Motivo: Arquivo não encontrado no servidor (HTTP 404)');
    expect(report).toContain('Arquivo de log: C:\\Logs\\mpv.log');
    expect(report).toContain('Detalhes técnicos:');
    expect(report).toContain('Log recente do mpv:');
  });
});