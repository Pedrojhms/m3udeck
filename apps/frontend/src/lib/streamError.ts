/**
 * Derivação de motivo de erro de stream no Renderer (cartão companheiro do bug
 * mpv). Espelha as regras do backend (`apps/backend/src/player-engine.ts`:
 * `sanitizeLogText`/`summarizeLogReason`) sem importar código de backend: o
 * frontend só depende de `@m3udeck/contracts`.
 *
 * Regras:
 * - Nenhum motivo jamais expõe URL ou credencial: URLs http(s) viram `[url]`
 *   e `usuário:senha@host` vira `[cred]` antes de irem para a UI.
 * - O motivo claro do bloco de erro é derivado de `PlayerState.errorMessage`
 *   (padrões HTTP/rede); sem correspondência, resume-se `errorDetails`
 *   (linhas sanitizadas da tentativa atual) e, por último,
 *   `EngineDiagnostics.logMessages` (ring buffer do mpv).
 */

/** Máscara URLs e credenciais em texto livre antes de exibir na UI. */
export function sanitizeUiText(text: string): string {
  return text
    .replace(/https?:\/\/[^\s'"]+/gi, '[url]')
    .replace(/\b[^\s:'"]+:[^\s:'"]+@[^\s:'"]+/g, '[cred]');
}

interface ReasonPattern {
  test: RegExp;
  reason: string;
}

/** Tabela de padrões → motivo claro (ordem = prioridade de correspondência). */
const REASON_PATTERNS: readonly ReasonPattern[] = [
  { test: /could not resolve hostname/i, reason: 'Canal offline: o hostname do servidor não resolve' },
  { test: /connection refused/i, reason: 'Conexão recusada pelo servidor do canal' },
  { test: /timed?\s?out/i, reason: 'Timeout de rede ao conectar no canal' },
  { test: /\b401\b|unauthorized/i, reason: 'Autenticação recusada pelo servidor (HTTP 401)' },
  { test: /\b403\b|forbidden/i, reason: 'Acesso negado pelo servidor (HTTP 403)' },
  { test: /\b404\b|not found/i, reason: 'Arquivo não encontrado no servidor (HTTP 404)' },
  { test: /no frame|non-existing pps|corrupt/i, reason: 'Fluxo de vídeo corrompido ou incompleto' },
  { test: /\beof\b|end of file/i, reason: 'O servidor encerrou a transmissão' },
];

/** Motivo claro para um texto de erro, ou `null` quando nenhum padrão casa. */
export function matchStreamReason(text: string): string | null {
  for (const pattern of REASON_PATTERNS) {
    if (pattern.test.test(text)) return pattern.reason;
  }
  return null;
}

/**
 * Resume um ring buffer de logs do mpv (mais recente primeiro na varredura) no
 * primeiro padrão conhecido encontrado de trás para frente — mesma heurística
 * do `summarizeLogReason` do backend.
 */
export function summarizeStreamReason(messages: readonly string[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message == null) continue;
    const reason = matchStreamReason(message);
    if (reason != null) return reason;
  }
  return null;
}

export interface StreamErrorReasonInput {
  errorMessage?: string | null;
  /** Linhas sanitizadas da tentativa atual (`PlayerState.errorDetails`). */
  errorDetails?: readonly string[] | null;
  /** Ring buffer sanitizado do mpv (`EngineDiagnostics.logMessages`). */
  logMessages?: readonly string[] | null;
}

/**
 * Motivo resumido exibido no bloco de erro:
 * 1. padrão conhecido em `errorMessage` → motivo claro;
 * 2. senão, resumo de `errorDetails` (tentativa atual);
 * 3. senão, resumo de `logMessages` (diagnósticos do motor);
 * 4. senão, `errorMessage` bruto sanitizado (sem URL/credencial);
 * 5. senão, `null` (a UI mostra o texto genérico de erro desconhecido).
 */
export function deriveStreamErrorReason(input: StreamErrorReasonInput): string | null {
  const { errorMessage, errorDetails, logMessages } = input;
  if (errorMessage != null && errorMessage.length > 0) {
    const direct = matchStreamReason(errorMessage);
    if (direct != null) return direct;
  }
  if (errorDetails != null && errorDetails.length > 0) {
    const fromDetails = summarizeStreamReason(errorDetails);
    if (fromDetails != null) return fromDetails;
  }
  if (logMessages != null && logMessages.length > 0) {
    const fromLogs = summarizeStreamReason(logMessages);
    if (fromLogs != null) return fromLogs;
  }
  if (errorMessage != null && errorMessage.length > 0) {
    return sanitizeUiText(errorMessage);
  }
  return null;
}

export interface DiagnosticReportInput extends StreamErrorReasonInput {
  title?: string | null;
  itemId?: string | null;
  status?: string | null;
  /** Caminho do `--log-file` do mpv (`EngineDiagnostics.logFile`). */
  logFile?: string | null;
}

/** Texto coleável do botão "Copiar diagnóstico" (sem URLs/credenciais). */
export function buildDiagnosticReport(input: DiagnosticReportInput): string {
  const { title, itemId, status, logFile, errorMessage, errorDetails, logMessages } = input;
  const reason = deriveStreamErrorReason(input);
  const lines: string[] = [
    'M3UDeck — diagnóstico de reprodução',
    `Item: ${title ?? '—'} (${itemId ?? '—'})`,
    `Status: ${status ?? '—'}`,
    `Motivo: ${reason ?? '—'}`,
    `Mensagem do motor: ${errorMessage != null ? sanitizeUiText(errorMessage) : '—'}`,
    `Arquivo de log: ${logFile ?? '—'}`,
    'Detalhes técnicos:',
  ];
  if (errorDetails != null && errorDetails.length > 0) {
    for (const line of errorDetails) lines.push(sanitizeUiText(line));
  } else {
    lines.push('(nenhum)');
  }
  lines.push('Log recente do mpv:');
  if (logMessages != null && logMessages.length > 0) {
    for (const line of logMessages.slice(-20)) lines.push(sanitizeUiText(line));
  } else {
    lines.push('(nenhum)');
  }
  return lines.join('\n');
}