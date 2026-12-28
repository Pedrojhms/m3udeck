import net from 'node:net';

/**
 * Cliente do JSON IPC do mpv sobre Named Pipe do Windows (ADR-001):
 * o mpv roda como servidor (`--input-ipc-server=<pipe>`); o backend conecta
 * como cliente e troca mensagens JSON delimitadas por `\n`.
 *
 * Protocolo:
 * - request:  `{"command":[...],"request_id":N}`
 * - reply:    `{"request_id":N,"error":"success"}` (ou `error` com mensagem)
 * - evento:   `{"event":"file-loaded"}` / `{"event":"property-change","name":...,"data":...}`
 *
 * O mpv cria o pipe alguns ms após o spawn: `connect` tenta com retry até um
 * prazo, e replies com `error != "success"` rejeitam a requisição pendente.
 */

export interface IpcEvent {
  event: string;
  name?: string;
  data?: unknown;
  [key: string]: unknown;
}

export interface IpcReply {
  request_id?: number;
  error?: string | { error: string };
  data?: unknown;
  [key: string]: unknown;
}

export interface IpcClient {
  connect(): Promise<void>;
  send(command: readonly unknown[]): Promise<IpcReply>;
  onEvent(listener: (event: IpcEvent) => void): void;
  close(): void;
  readonly connected: boolean;
}

const CONNECT_DEADLINE_MS = 5000;
const CONNECT_RETRY_DELAY_MS = 50;
const SEND_TIMEOUT_MS = 5000;
const MAX_BUFFER_CHARS = 1024 * 1024;

export class MpvIpcClient implements IpcClient {
  private socket: net.Socket | null = null;
  private buffer = '';
  private nextRequestId = 1;
  private readonly pending = new Map<number, { resolve: (reply: IpcReply) => void; reject: (err: Error) => void }>();
  private readonly eventListeners = new Set<(event: IpcEvent) => void>();

  constructor(
    private readonly pipeName: string,
    private readonly connectFn: (name: string) => net.Socket = (name) => net.connect(name),
    private readonly connectDeadlineMs: number = CONNECT_DEADLINE_MS,
  ) {}

  get connected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + this.connectDeadlineMs;
      const tryConnect = (): void => {
        const socket = this.connectFn(this.pipeName);
        this.socket = socket;
        let settled = false;
        const fail = (err: Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          if (Date.now() < deadline) {
            // o mpv cria o pipe pouco após o spawn: tenta de novo até o prazo
            setTimeout(tryConnect, CONNECT_RETRY_DELAY_MS);
          } else {
            reject(err);
          }
        };
        const timer = setTimeout(
          () => fail(new Error(`Timeout conectando ao pipe ${this.pipeName}`)),
          Math.max(CONNECT_RETRY_DELAY_MS, deadline - Date.now()),
        );
        socket.setEncoding('utf8');
        socket.on('connect', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        });
        socket.on('error', (err) => fail(err));
        socket.on('close', () => {
          if (settled) {
            this.failAll(new Error('Pipe fechado pelo servidor'));
          } else {
            fail(new Error(`Pipe fechado antes de conectar: ${this.pipeName}`));
          }
        });
        socket.on('data', (chunk: string) => this.onData(chunk));
      };
      tryConnect();
    });
  }

  private failAll(err: Error): void {
    for (const entry of this.pending.values()) {
      entry.reject(err);
    }
    this.pending.clear();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_BUFFER_CHARS) {
      // linha sem newline crescente: descarta para não crescer sem limite
      this.buffer = '';
      this.failAll(new Error('Buffer IPC excedido sem newline'));
      this.socket?.destroy();
      return;
    }
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        this.handleLine(line);
      }
      newlineIndex = this.buffer.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return; // linha corrompida: ignora sem abortar
    }
    if (parsed === null || typeof parsed !== 'object') return;
    const message = parsed as Record<string, unknown>;
    if (typeof message['event'] === 'string') {
      const event = message as unknown as IpcEvent;
      for (const listener of this.eventListeners) {
        listener(event);
      }
      return;
    }
    const requestId = message['request_id'];
    if (typeof requestId === 'number') {
      const entry = this.pending.get(requestId);
      if (entry !== undefined) {
        this.pending.delete(requestId);
        const error = message['error'];
        if (error !== undefined && error !== 'success') {
          entry.reject(new Error(`mpv respondeu com erro: ${describeIpcError(error)}`));
        } else {
          entry.resolve(message as unknown as IpcReply);
        }
      }
    }
  }

  send(command: readonly unknown[]): Promise<IpcReply> {
    return new Promise((resolve, reject) => {
      const socket = this.socket;
      if (socket === null || socket.destroyed) {
        reject(new Error('Pipe não conectado'));
        return;
      }
      const requestId = this.nextRequestId++;
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Timeout aguardando resposta do mpv (command ${JSON.stringify(command)})`));
      }, SEND_TIMEOUT_MS);
      this.pending.set(requestId, {
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      const payload = `${JSON.stringify({ command, request_id: requestId })}\n`;
      socket.write(payload, (err) => {
        if (err !== undefined && err !== null) {
          this.pending.delete(requestId);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  onEvent(listener: (event: IpcEvent) => void): void {
    this.eventListeners.add(listener);
  }

  close(): void {
    this.eventListeners.clear();
    this.failAll(new Error('Cliente IPC fechado'));
    this.socket?.destroy();
    this.socket = null;
  }
}

function describeIpcError(error: unknown): string {
  if (typeof error === 'string') return error;
  if (typeof error === 'object' && error !== null) {
    const obj = error as Record<string, unknown>;
    if (typeof obj['error'] === 'string') return obj['error'];
  }
  return JSON.stringify(error);
}