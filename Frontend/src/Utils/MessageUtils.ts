// The player survives a WebSocket reconnect. Send an ordered snapshot with every
// transition so a late close or a reconnect can't expose a playing file to cleanup.
const viewedFiles = new Map<string, number>();
let viewRevision = 0;
let previewVisible = false;
let previewRevision = 0;

export const sendMessageToBackend = (method: string, parameters?: any) => {
  if (method === 'VideoViewState') {
    const path = parameters.FilePath;
    const count = (viewedFiles.get(path) ?? 0) + (parameters.Open ? 1 : -1);
    if (count > 0) viewedFiles.set(path, count);
    else viewedFiles.delete(path);
  }
  if (method === 'NewConnection' || method === 'VideoViewState') {
    viewRevision = Math.max(
      viewRevision + 1,
      Math.floor((performance.timeOrigin + performance.now()) * 1000),
    );
    parameters = {
      ...parameters,
      Views: Array.from(viewedFiles.keys()),
      ViewRevision: viewRevision,
    };
  }
  if (method === 'RecordingPreviewVisibility' || method === 'NewConnection') {
    if (method === 'RecordingPreviewVisibility') previewVisible = parameters.visible === true;
    previewRevision = Math.max(
      previewRevision + 1,
      Math.floor((performance.timeOrigin + performance.now()) * 1000),
    );
    parameters = {
      ...parameters,
      PreviewVisible: previewVisible,
      PreviewRevision: previewRevision,
    };
  }
  const message = { Method: method, Parameters: parameters };
  if ((window as any).external && typeof (window as any).external.sendMessage === 'function') {
    const messageString = JSON.stringify(message);
    (window as any).external.sendMessage(messageString);
  } else {
    console.error('window.external.sendMessage is not available.');
  }
};
