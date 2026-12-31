import { randomUUID } from 'node:crypto';
import type { PlaylistSyncProgress } from '@m3udeck/contracts';

/** Estados do job de sync (docs/openapi/v1.yaml — schema Job.state). */
export type SyncJobState = 'queued' | 'running' | 'done' | 'error';

/** Job de sync mantido em memória pelo gateway (contrato Job). */
export interface SyncJob {
  readonly id: string;
  readonly sourceId: string;
  state: SyncJobState;
  /** Progresso 0..1 durante running; null quando não há. */
  progress: number | null;
  itemCount: number | null;
  error: string | null;
}

/** Projeção pública do job (shape do contrato). */
export interface SyncJobView {
  id: string;
  sourceId: string;
  state: SyncJobState;
  progress: number | null;
  /**
   * Contagem de itens ao concluir. Ausente (não null) enquanto o job não
   * termina — o snapshot congelado declara `itemCount: integer` opcional,
   * sem null (drift detectado pelo harness de contrato M7-09).
   */
  itemCount?: number;
  error: string | null;
}

export function jobView(job: SyncJob): SyncJobView {
  return {
    id: job.id,
    sourceId: job.sourceId,
    state: job.state,
    progress: job.progress,
    ...(job.itemCount !== null ? { itemCount: job.itemCount } : {}),
    error: job.error,
  };
}

/** Limite de jobs retidos em memória (os mais antigos são descartados). */
const MAX_JOBS = 200;

/**
 * Registro de jobs de sync em memória do processo do gateway. O progresso é
 * mapeado por fases do SyncService em bandas determinísticas:
 * download 0–0.4 (proporção receivedBytes/totalBytes quando conhecido),
 * parse 0.4–0.9 (parsedCount sobre a contagem anterior da fonte),
 * persist 0.95, done 1.
 */
export class SyncJobManager {
  private readonly jobs = new Map<string, SyncJob>();
  private readonly estimates = new Map<string, number>();

  /** Cria um job em estado queued para a fonte; resolve o id do job. */
  create(sourceId: string, previousItemCount: number): SyncJob {
    const job: SyncJob = {
      id: randomUUID(),
      sourceId,
      state: 'queued',
      progress: null,
      itemCount: null,
      error: null,
    };
    this.jobs.set(job.id, job);
    this.estimates.set(job.id, Math.max(previousItemCount, 1));
    this.evictOverflow();
    return job;
  }

  get(id: string): SyncJob | undefined {
    return this.jobs.get(id);
  }

  /** Job em execução (queued|running) para a fonte — base do rate-limit 429. */
  runningFor(sourceId: string): SyncJob | undefined {
    for (const job of this.jobs.values()) {
      if (job.sourceId === sourceId && (job.state === 'queued' || job.state === 'running')) {
        return job;
      }
    }
    return undefined;
  }

  markRunning(id: string): void {
    const job = this.jobs.get(id);
    if (job && job.state === 'queued') job.state = 'running';
  }

  /** Atualiza o progresso a partir do progresso de sync do core. */
  onProgress(id: string, progress: PlaylistSyncProgress): void {
    const job = this.jobs.get(id);
    if (!job || job.state !== 'running') return;
    const estimate = this.estimates.get(id) ?? 1;
    if (progress.phase === 'download') {
      const total = progress.totalBytes;
      job.progress =
        total !== undefined && total > 0
          ? 0.4 * Math.min((progress.receivedBytes ?? 0) / total, 1)
          : null;
    } else if (progress.phase === 'parse') {
      job.progress = 0.4 + 0.5 * Math.min((progress.parsedCount ?? 0) / estimate, 1);
    } else if (progress.phase === 'persist') {
      job.progress = 0.95;
    }
  }

  markDone(id: string, itemCount: number): void {
    const job = this.jobs.get(id);
    if (!job) return;
    job.state = 'done';
    job.progress = 1;
    job.itemCount = itemCount;
    this.estimates.delete(id);
  }

  markError(id: string, message: string): void {
    const job = this.jobs.get(id);
    if (!job) return;
    job.state = 'error';
    job.error = message;
    this.estimates.delete(id);
  }

  /**
   * Nitpick #4: eviction só descarta jobs TERMINAIS (done|error), do mais
   * antigo — um job queued|running nunca é descartado, senão a proteção do
   * 429 (runningFor) some e um segundo sync da mesma fonte passa. Se todos
   * os jobs retidos estão ativos, o mapa pode exceder MAX_JOBS temporariamente.
   */
  private evictOverflow(): void {
    while (this.jobs.size > MAX_JOBS) {
      let victim: string | null = null;
      for (const [id, job] of this.jobs) {
        if (job.state === 'done' || job.state === 'error') {
          victim = id;
          break;
        }
      }
      if (victim === null) break;
      this.jobs.delete(victim);
      this.estimates.delete(victim);
    }
  }
}