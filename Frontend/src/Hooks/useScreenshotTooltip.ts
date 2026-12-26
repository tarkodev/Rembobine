import { useMemo } from 'react';
import { useAppState } from '../Context/AppStateContext';
import { BookmarkType, type Bookmark, type Screenshot } from '../Models/types';
import { getFileName } from '../Utils/FileUtils';
import { getScreenshotMediaId } from '../Utils/ScreenshotUtils';

export function useScreenshotTooltip() {
  const { content, recording } = useAppState();
  return useMemo(() => {
    const videos = new Map<string, string>();
    const captures = new Map<string, string>();
    function indexBookmarks(bookmarks: Bookmark[], name: string) {
      for (const mark of bookmarks) {
        if (mark.type === BookmarkType.ScreenshotSaved && mark.mediaId && !mark.inherited)
          captures.set(mark.mediaId, name);
      }
    }
    for (const video of content) {
      const name = getFileName(video.filePath);
      if (!name) continue;
      videos.set(video.id, name);
      if (video.type === 'Session') indexBookmarks(video.bookmarks ?? [], name);
    }
    const liveFile = recording?.activeFile ?? recording;
    const liveName = liveFile?.filePath && getFileName(liveFile.filePath);
    if (liveName) indexBookmarks(liveFile?.bookmarks ?? [], liveName);
    return (screenshot: Screenshot) =>
      videos.get(screenshot.sourceVideoId ?? '') ??
      screenshot.sourceVideoFileName ??
      captures.get(getScreenshotMediaId(screenshot) ?? '') ??
      screenshot.fileName;
  }, [content, recording]);
}
