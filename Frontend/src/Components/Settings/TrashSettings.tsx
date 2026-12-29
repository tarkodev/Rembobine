import { useEffect, useState } from 'react';
import { ArchiveRestore, Monitor, Trash2 } from 'lucide-react';
import type { Settings } from '../../Models/types';
import type { DeleteMode } from '../../Utils/Deletion';
import { useAppState } from '../../Context/AppStateContext';
import { useSelectedMenu } from '../../Context/SelectedMenuContext';
import Button from '../Button';

const modes = [
  {
    id: 'Rembobine',
    label: 'Rembobine Trash',
    icon: ArchiveRestore,
    detail: 'Restore titles, bookmarks, linked screenshots and webcam files.',
  },
  {
    id: 'Windows',
    label: 'Windows Recycle Bin',
    icon: Monitor,
    detail: 'Recover files in Explorer. Windows sets the limit. App links may be lost.',
  },
  {
    id: 'Permanent',
    label: 'Delete permanently',
    icon: Trash2,
    detail: 'Release the space immediately. No recovery from either bin.',
  },
] as const;

export default function TrashSettings({
  settings,
  updateSettings,
}: {
  settings: Settings;
  updateSettings: (value: Partial<Settings>) => void;
}) {
  const { manualDeleteMode, trashRetentionDays } = settings;
  const { setSelectedMenu } = useSelectedMenu();
  const { platform } = useAppState();
  const [days, setDays] = useState(String(trashRetentionDays || 7));
  useEffect(() => {
    if (trashRetentionDays) setDays(String(trashRetentionDays));
  }, [trashRetentionDays]);
  const valid = Number.isInteger(Number(days)) && Number(days) >= 1 && Number(days) <= 3650;
  const setMode = (mode: DeleteMode) => {
    if (mode !== manualDeleteMode) updateSettings({ manualDeleteMode: mode });
  };
  return (
    <fieldset className="mt-5 border-t border-base-400 pt-4">
      <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
        <div>
          <h3 id="manual-delete-title" className="font-semibold">
            Manual deletion
          </h3>
          <p className="text-sm text-base-content/70">
            For videos, screenshots and originals removed after a cut.
          </p>
        </div>
        <Button type="button" size="sm" onClick={() => setSelectedMenu('Trash')}>
          <Trash2 size={16} />
          Open Trash
        </Button>
      </div>
      <div
        role="radiogroup"
        aria-labelledby="manual-delete-title"
        className="grid gap-2 min-[1100px]:grid-cols-3"
      >
        {modes.map(({ id, label, detail, icon: Icon }) => {
          if (id === 'Windows' && platform !== 'windows') return null;
          const checked = manualDeleteMode === id;
          return (
            <label
              key={id}
              className={`cursor-pointer rounded-lg border p-3 flex items-start gap-2 ${checked ? 'border-primary bg-primary/5' : 'border-base-400 bg-base-200 hover:border-base-content/30'}`}
            >
              <input
                type="radio"
                name="manualDeleteMode"
                value={id}
                checked={checked}
                aria-label={label}
                onChange={() => setMode(id)}
                className="radio radio-primary radio-sm shrink-0 mt-0.5"
              />
              <span className="flex flex-col gap-1">
                <span className="font-medium flex items-center gap-1.5">
                  <Icon size={16} className={checked ? 'text-primary' : 'opacity-60'} />
                  {label}
                </span>
                <span className="text-sm text-base-content/70">{detail}</span>
              </span>
            </label>
          );
        })}
      </div>
      {manualDeleteMode === 'Rembobine' && (
        <div className="mt-3 p-3 rounded-lg bg-base-200">
          <div className="flex gap-3 items-center flex-wrap">
            <label className="cursor-pointer flex items-center gap-2">
              <input
                type="checkbox"
                className="checkbox checkbox-primary checkbox-sm"
                checked={trashRetentionDays > 0}
                onChange={(event) =>
                  updateSettings({
                    trashRetentionDays: event.target.checked ? (valid ? Number(days) : 7) : 0,
                  })
                }
              />
              Automatically delete from Trash
            </label>
            {trashRetentionDays > 0 ? (
              <label className="inline-flex items-center gap-2 text-sm">
                After
                <input
                  type="number"
                  min={1}
                  max={3650}
                  step={1}
                  name="trashRetentionDays"
                  aria-label="Days in Trash"
                  aria-invalid={!valid}
                  value={days}
                  onChange={(e) => setDays(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                  }}
                  onBlur={() => {
                    if (valid && Number(days) !== trashRetentionDays)
                      updateSettings({ trashRetentionDays: Number(days) });
                    else setDays(String(trashRetentionDays));
                  }}
                  className="input input-sm input-bordered bg-base-300 w-24"
                />
                {Number(days) === 1 ? 'day' : 'days'}
              </label>
            ) : (
              <span className="text-sm text-base-content/70">Never</span>
            )}
          </div>
          {!valid && trashRetentionDays > 0 && (
            <p className="mt-1 text-warning text-sm" role="alert">
              Enter a whole number from 1 to 3650.
            </p>
          )}
          <p className="text-sm mt-2 text-base-content/70">
            Applies to new items. Existing dates stay the same. Trash uses disk space until emptied
            and is excluded from the library limit.
          </p>
        </div>
      )}
      {manualDeleteMode === 'Windows' && (
        <p className="text-sm mt-2 text-base-content/75">
          On supported local drives only. If Windows cannot recycle a file, Rembobine keeps it.
        </p>
      )}
      <p className="mt-2 text-sm text-base-content/70">
        Automatic library cleanup, compression replacement and discarding a live recording still
        remove files permanently.
      </p>
    </fieldset>
  );
}
