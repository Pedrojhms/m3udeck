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

const CONNECT_TIMEOUT_MS = 5000;
const SEND_TIMEOUT_MS = 5000;

export class MpvIpcClient implements IpcClient {
  private socket: net.Socket | null = null;
  private buffer = '';
  private nextRequestId = 1;
  private readonly pending = new Map<number, { resolve: (reply: IpcReply) => void; reject: (err: Error) => void }>();
  private readonly eventListeners = new Set<(event: IpcEvent) => void>();

  constructor(
    private readonly pipeName: string,
    private readonly connectFn: (name: string) => net.Socket = (name) => net.connect(name),
  ) {}

  get connected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = this.connectFn(this.pipeName);
      this.socket = socket;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error(`Timeout conectando ao pipe ${this.pipeName}`));
        }
      }, CONNECT_TIMEOUT_MS);
      socket.setEncoding('utf8');
      socket.on('connect', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });
      socket.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        } else {
          this.failAll(new Error(`Pipe encerrado: ${err.message}`));
        }
      });
      socket.on('close', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Pipe fechado antes de conectar: ${this.pipeName}`));
        }
        this.failAll(new Error('Pipe fechado pelo servidor'));
      });
      socket.on('data', (chunk: string) => this.onData(chunk));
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
        entry.resolve(message as unknown as IpcReply);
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