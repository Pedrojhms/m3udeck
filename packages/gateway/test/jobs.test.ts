import { describe, expect, it } from 'vitest';
import { SyncJobManager, jobView } from '../src/jobs.js';

/**
 * Nitpick #4 da review do M6: a eviction de jobs podia descartar um job ainda
 * running — perdendo a proteção do 429 (runningFor) e permitindo um segundo
 * sync simultâneo da mesma fonte. A eviction agora só descarta jobs terminais.
 */

const MAX_JOBS = 200;

function fillDone(manager: SyncJobManager, count: number, sourceId = 'src'): void {
  for (let i = 0; i < count; i += 1) {
    const job = manager.create(sourceId, 1);
    manager.markDone(job.id, 1);
  }
}

describe('SyncJobManager eviction (não descarta jobs running)', () => {
  it('eviction descarta o job terminal mais antigo, nunca o running', () => {
    const manager = new SyncJobManager();
    fillDone(manager, MAX_JOBS);
    const oldestDone = manager.get(manager['jobs'].keys().next().value as string)!;
    expect(oldestDone.state).toBe('done');

    // Job running + overflow: a eviction deve tirar o done mais antigo e
    // deixar o running intacto (a proteção do 429 depende dele).
    const running = manager.create('src-running', 1);
    manager.markRunning(running.id);
    manager.create('src-overflow', 1);

    expect(manager.get(running.id)).toBeDefined();
    expect(manager.get(running.id)?.state).toBe('running');
    expect(manager.get(oldestDone.id)).toBeUndefined();
    // runningFor continua encontrando o job running da fonte.
    expect(manager.runningFor('src-running')?.id).toBe(running.id);
  });

  it('quando todos os jobs estão ativos, ninguém é descartado (mapa excede o teto)', () => {
    const manager = new SyncJobManager();
    const jobs = [];
    for (let i = 0; i < MAX_JOBS; i += 1) {
      const job = manager.create(`src-${i}`, 1);
      manager.markRunning(job.id);
      jobs.push(job);
    }
    const extra = manager.create('src-extra', 1);
    // Nenhum job terminal existe: a eviction para e todos os ativos ficam.
    expect(manager.get(extra.id)).toBeDefined();
    for (const job of jobs) {
      expect(manager.get(job.id)).toBeDefined();
    }
  });

  it('jobs error também são descartáveis; o mais antigo primeiro', () => {
    const manager = new SyncJobManager();
    fillDone(manager, MAX_JOBS - 1);
    const errored = manager.create('src-err', 1);
    manager.markError(errored.id, 'falhou');
    const running = manager.create('src-run', 1);
    manager.markRunning(running.id);
    // Overflow: descarta o done mais antigo (o primeiro criado).
    manager.create('src-overflow', 1);
    expect(manager.get(running.id)).toBeDefined();
    expect(manager.get(errored.id)).toBeDefined();
  });

  it('jobView projeta o estado sem campos internos', () => {
    const manager = new SyncJobManager();
    const job = manager.create('src', 3);
    manager.markRunning(job.id);
    // Snapshot congelado: itemCount é integer opcional — ausente (não null)
    // enquanto o job não conclui (drift corrigido no M7-09).
    const view = jobView(manager.get(job.id)!);
    expect(view).toEqual({
      id: job.id,
      sourceId: 'src',
      state: 'running',
      progress: null,
      error: null,
    });
    expect(view).not.toHaveProperty('itemCount');
    manager.markDone(job.id, 3);
    expect(jobView(manager.get(job.id)!).itemCount).toBe(3);
  });
});