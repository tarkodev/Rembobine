import { sendMessageToBackend } from './MessageUtils';
import { ContentType, type Screenshot } from '../Models/types';

export const getFileName = (path: string) => path.split(/[\\/]/).pop();

const requestedPort = Number(new URLSearchParams(window.location.search).get('mediaPort'));
const mediaPort =
  Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort <= 65535
    ? requestedPort
    : 44232;
export const mediaOrigin = `http://localhost:${mediaPort}`;

export const getTrashPreviewUrl = (id: string) =>
  `${mediaOrigin}/api/trash-preview?id=${encodeURIComponent(id)}`;

export const getThumbnailUrl = (filePath: string, revision?: string) =>
  `${mediaOrigin}/api/thumbnail?input=${encodeURIComponent(filePath)}` +
  (revision ? `&revision=${encodeURIComponent(revision)}` : '');

export const getContentFileUrl = (filePath: string) =>
  `${mediaOrigin}/api/content?input=${encodeURIComponent(filePath)}`;

export const getScreenshotUrl = (image: Screenshot) =>
  getContentFileUrl(image.filePath) +
  (image.selectionId ? `&selection=${encodeURIComponent(image.selectionId)}` : '');

export const getVideoPlaybackUrl = (filePath: string, type: ContentType, id: string) => {
  const live = id.startsWith('live-') ? `&live=${id}` : '';
  const clock = !live && type === 'Session' ? '&playback=1' : '';
  return `${getContentFileUrl(filePath)}&type=${type.toLowerCase()}${live}${clock}`;
};

export const openFileLocation = (filePath: string) => {
  if (!filePath) return;
  sendMessageToBackend('OpenFileLocation', { FilePath: filePath });
};

export const contentTypeToFolderName = (type: ContentType): string => {
  switch (type) {
    case 'Session':
      return 'Full Sessions';
    case 'Buffer':
      return 'Replay Buffers';
    case 'Clip':
      return 'Clips';
    default:
      return 'Highlights';
  }
};
