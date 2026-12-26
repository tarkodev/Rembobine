import type { Settings } from '../Models/types';

export type DeleteMode = Settings['manualDeleteMode'];

export function deletion(mode: DeleteMode = 'Permanent', days = 7) {
  const parameters = { DeleteMode: mode, TrashDays: days };
  if (mode === 'Rembobine') {
    return {
      parameters,
      action: 'Move to Trash',
      original: 'Move original to Trash',
      detail:
        days === 0
          ? 'Restore from Rembobine Trash any time before you empty it.'
          : `Restore from Rembobine Trash for ${days} ${days === 1 ? 'day' : 'days'}. Then the files are permanently deleted.`,
    };
  }
  if (mode === 'Windows') {
    return {
      parameters,
      action: 'Move to Recycle Bin',
      original: 'Recycle original',
      detail:
        'Restore the files from the Windows Recycle Bin. Windows controls how long they stay there.',
    };
  }
  return {
    parameters,
    action: 'Delete',
    original: 'Delete original',
    detail: 'This action cannot be undone.',
  };
}
