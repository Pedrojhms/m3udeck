// Ícones SVG inline do player (estilo streaming) — FE-PLAYER-ICONS.
// Sem dependência nova: cada ícone é um <svg> com currentColor (herda a cor do
// botão), aria-hidden (o rótulo acessível vive no botão) e data-icon para os
// testes asserirem o ícone dinâmico (volume mudo/baixo/médio/alto).
// Traço/cheio em viewBox 24×24; os botões de ícone têm área de 36×36 px (CSS).

interface IconProps {
  /** Nome do ícone para asserções de teste (data-icon). */
  name: string;
}

function Svg({
  name,
  children,
  filled = false,
}: IconProps & { children: React.ReactNode; filled?: boolean }) {
  return (
    <svg
      className="icon"
      data-icon={name}
      width="20"
      height="20"
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill={filled ? 'currentColor' : 'none'}
      stroke={filled ? 'none' : 'currentColor'}
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

/** Play: triângulo preenchido. */
export function PlayIcon() {
  return (
    <Svg name="play" filled>
      <path d="M8 5v14l11-7z" />
    </Svg>
  );
}

/** Pause: duas barras. */
export function PauseIcon() {
  return (
    <Svg name="pause" filled>
      <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" />
    </Svg>
  );
}

/** Stop (■): quadrado discreto. */
export function StopIcon() {
  return (
    <Svg name="stop" filled>
      <rect x="6.5" y="6.5" width="11" height="11" rx="1.5" />
    </Svg>
  );
}

/** Voltar 10 s: seta circular anti-horária + número 10. */
export function SkipBackIcon() {
  return (
    <Svg name="skip-back">
      <polyline points="1 4 1 10 7 10" />
      <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
      <text x="12.5" y="15.5" textAnchor="middle" fontSize="8" fill="currentColor" stroke="none">
        10
      </text>
    </Svg>
  );
}

/** Avançar 10 s: seta circular horária + número 10. */
export function SkipForwardIcon() {
  return (
    <Svg name="skip-forward">
      <polyline points="23 4 23 10 17 10" />
      <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
      <text x="11.5" y="15.5" textAnchor="middle" fontSize="8" fill="currentColor" stroke="none">
        10
      </text>
    </Svg>
  );
}

/**
 * Volume dinâmico: altifalante + arcos conforme o nível.
 * muted = altifalante com X; low = 1 arco; medium = 2 arcos; high = 3 arcos.
 */
export function VolumeIcon({ level }: { level: 'muted' | 'low' | 'medium' | 'high' }) {
  if (level === 'muted') {
    return (
      <Svg name="volume-muted">
        <path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor" stroke="none" />
        <path d="M16.5 9.5l5 5M21.5 9.5l-5 5" />
      </Svg>
    );
  }
  return (
    <Svg name={`volume-${level}`}>
      <path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor" stroke="none" />
      <path d="M15.5 9.5a3.5 3.5 0 0 1 0 5" />
      {level !== 'low' && <path d="M18 7a7 7 0 0 1 0 10" />}
      {level === 'high' && <path d="M20.5 4.5a10.5 10.5 0 0 1 0 15" />}
    </Svg>
  );
}

/** Áudio e legendas: bolha de legenda com duas linhas. */
export function SubtitlesIcon() {
  return (
    <Svg name="subtitles">
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M7 15h4M13 15h4" />
    </Svg>
  );
}

/** Modo teatro — expandir: cantos abrindo para fora. */
export function TheaterExpandIcon() {
  return (
    <Svg name="theater-expand">
      <path d="M8 3H5a2 2 0 0 0-2 2v3" />
      <path d="M16 3h3a2 2 0 0 1 2 2v3" />
      <path d="M8 21H5a2 2 0 0 1-2-2v-3" />
      <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
    </Svg>
  );
}

/** Modo teatro — reduzir: cantos fechando para dentro. */
export function TheaterCollapseIcon() {
  return (
    <Svg name="theater-collapse">
      <path d="M8 3v3a2 2 0 0 1-2 2H3" />
      <path d="M16 3v3a2 2 0 0 0 2 2h3" />
      <path d="M8 21v-3a2 2 0 0 0-2-2H3" />
      <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
    </Svg>
  );
}

/** Tela cheia: quatro cantos [ ]. */
export function FullscreenIcon() {
  return (
    <Svg name="fullscreen">
      <path d="M4 9V4h5" />
      <path d="M20 9V4h-5" />
      <path d="M4 15v5h5" />
      <path d="M20 15v5h-5" />
    </Svg>
  );
}

/** Sair da tela cheia: cantos invertidos (apontando para dentro). */
export function FullscreenExitIcon() {
  return (
    <Svg name="fullscreen-exit">
      <path d="M9 4v5H4" />
      <path d="M15 4v5h5" />
      <path d="M9 20v-5H4" />
      <path d="M15 20v-5h5" />
    </Svg>
  );
}