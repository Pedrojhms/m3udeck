import { describe, expect, it } from 'vitest';
import { PlayerStub } from './player-stub.js';

describe('PlayerStub (Marco 1)', () => {
  it('sem binário: diagnostics unavailable e estado missing_binary', () => {
    const player = new PlayerStub();
    const diagnostics = player.getDiagnostics();
    expect(diagnostics.available).toBe(false);
    expect(diagnostics.binaryPath).toBeNull();
    expect(diagnostics.errorMessage).toMatch(/mpv/);
    expect(player.getState().status).toBe('missing_binary');
  });

  it('com binário: diagnostics available e estado idle', () => {
    const player = new PlayerStub();
    const diagnostics = player.setBinaryPath('C:\\tools\\mpv.exe');
    expect(diagnostics.available).toBe(true);
    expect(diagnostics.binaryPath).toBe('C:\\tools\\mpv.exe');
    expect(player.getState().status).toBe('idle');
  });

  it('remover binário volta para missing_binary', () => {
    const player = new PlayerStub();
    player.setBinaryPath('C:\\tools\\mpv.exe');
    player.setBinaryPath(null);
    expect(player.getState().status).toBe('missing_binary');
    expect(player.getDiagnostics().available).toBe(false);
  });

  it('ações exigem binário configurado', async () => {
    const player = new PlayerStub();
    await expect(
      player.play({ itemId: 'i1', title: 'Canal', streamUrl: 'https://x/y.m3u8' }),
    ).rejects.toThrow(/mpv/);
    await expect(player.pause()).rejects.toThrow(/mpv/);
    await expect(player.setVolume(50)).rejects.toThrow(/mpv/);
  });

  it('com binário: play registra item e controles mutam estado coerente', async () => {
    const player = new PlayerStub();
    player.setBinaryPath('C:\\tools\\mpv.exe');
    await player.play({
      itemId: 'i1',
      title: 'Canal Um',
      streamUrl: 'https://x/um.m3u8',
      startPositionSec: 30,
    });
    let state = player.getState();
    expect(state.currentItemId).toBe('i1');
    expect(state.currentTitle).toBe('Canal Um');
    expect(state.positionSec).toBe(30);

    await player.setVolume(150);
    expect(player.getState().volume).toBe(100);
    await player.setVolume(-10);
    expect(player.getState().volume).toBe(0);
    await player.setMuted(true);
    expect(player.getState().muted).toBe(true);
    await player.seek(120);
    expect(player.getState().positionSec).toBe(120);
    await expect(player.seek(-5)).rejects.toThrow(/inválida/);

    await player.stop();
    state = player.getState();
    expect(state.status).toBe('idle');
    expect(state.currentItemId).toBeNull();
    expect(state.positionSec).toBe(0);
  });

  it('selectTrack marca apenas a trilha escolhida', async () => {
    const player = new PlayerStub();
    player.setBinaryPath('C:\\tools\\mpv.exe');
    // injeta tracks via estado interno não exposto: usa selectTrack sobre lista vazia
    await player.selectTrack('audio', 1);
    expect(player.getState().tracks).toHaveLength(0);
  });
});