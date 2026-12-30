import { dialog } from 'electron';
import type { PlaylistDialogs } from '@m3udeck/core';

/**
 * Diálogo nativo de playlist — implementação injetada no PlaylistService do
 * Core (ADR-004 §1: o Core nunca importa `electron`; o Desktop injeta).
 */
export const electronPlaylistDialogs: PlaylistDialogs = {
  async pickLocalFile(): Promise<string | null> {
    const result = await dialog.showOpenDialog({
      title: 'Selecionar playlist local',
      properties: ['openFile'],
      filters: [
        { name: 'Playlists M3U/M3U8', extensions: ['m3u', 'm3u8'] },
        { name: 'Todos os arquivos', extensions: ['*'] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0]!;
  },
};
