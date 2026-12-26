// The recorder owns one JPEG. Retain at most its URL during the transition
// to the saved card. Never keep a Blob URL or a per-recording history.
let latest: { path: string; url: string } | undefined;

export const getLiveThumbnail = (path: string) => (latest?.path === path ? latest.url : undefined);

export const setLiveThumbnail = (path: string, url?: string) => {
  if (url) latest = { path, url };
  else if (latest?.path === path) latest = undefined;
};
