// Run after building Frontend. Requires Playwright and ffmpeg on PATH.
// PW_ENTRY can point to a local playwright/index.mjs; BROWSER_PATH selects a Chromium executable.
import assert from "node:assert/strict";
import { checkStorageUi } from "./check-storage-ui.mjs";
import { checkCaptureFraming } from "./check-capture-framing.mjs";
import { checkTrashUi } from "./check-trash-ui.mjs";
import { checkDeferredDeletion } from "./check-deferred-deletion.mjs";
import { checkLiveEditor } from "./check-live-editor.mjs";
import { checkSegmentDrag, makeLongVideo } from "./check-segment-drag.mjs";
import { checkLibraryUi, checkRetimedPlayer } from "./check-library-ui.mjs";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";

const { chromium } = await import(
  process.env.PW_ENTRY ? pathToFileURL(process.env.PW_ENTRY) : "playwright"
);
const directory = await mkdtemp(join(tmpdir(), "segrabi-editor-"));
const fixture = join(directory, "source.mp4");
const formats = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
};
let browser;
try {
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=size=128x72:rate=30:duration=12,drawbox=w=8:h=8:color=white:t=fill:enable='mod(n,2)'",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    fixture,
  ]);
  const shortVideo = await readFile(fixture);
  const longVideo = await makeLongVideo(directory);
  let extendedSession = false;
  browser = await chromium.launch({
    executablePath: process.env.BROWSER_PATH,
    headless: true,
  });
  const page = await browser.newPage({
    viewport: { width: 1366, height: 768 },
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const base = {
    title: "Source session",
    fileName: "source",
    filePath: "X:/source.mp4",
    duration: "00:00:12",
    game: "Fixture",
    fileSizeKb: 1024,
    fileSize: "1 MB",
    createdAt: "2026-01-01T00:00:00Z",
    isImported: false,
    compressed: false,
    bookmarks: [],
  };
  const clip = {
    ...base,
    id: "clip",
    type: "Clip",
    title: "Exported clip",
    filePath: "X:/clip.mp4",
    fileName: "clip",
  };
  const session = { ...base, id: "session", type: "Session" };
  await page.addInitScript((session) => {
    window.WebSocket = class extends EventTarget {
      static OPEN = 1;
      readyState = 1;
      send() {}
      close() {}
    };
    window.testMessages = [];
    window.external.sendMessage = (text) =>
      window.testMessages.push(JSON.parse(text));
    localStorage.setItem(
      "segra.settings.v1",
      JSON.stringify({
        airplaneMode: true,
        stretch4By3: true,
        confirmBeforeDeleting: true,
        showLiveSessionCard: true,
        showAudioWaveformInTimeline: true,
        showBookmarksInFullscreen: true,
        highlightPaddingBefore: 4,
        highlightPaddingAfter: 2,
        games: [
          {
            name: "Fixture",
            paths: [],
            highlightPaddingOverride: { before: 2.5, after: 3 },
          },
        ],
        defaultMenuItem: "Full Sessions",
        clipClearSegmentsAfterCreatingClip: false,
      }),
    );
    localStorage.setItem(
      "segra.appstate.v1",
      JSON.stringify({ content: [session], screenshots: [] }),
    );
  }, session);
  await page.route("http://editor.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (process.env.SEGRA_UI_BASE) {
      const response = await fetch(new URL(path, process.env.SEGRA_UI_BASE));
      return route.fulfill({
        status: response.status,
        contentType: response.headers.get("content-type"),
        body: Buffer.from(await response.arrayBuffer()),
      });
    }
    const file = join("Frontend/dist", path === "/" ? "index.html" : path);
    return route.fulfill({ path: file, contentType: formats[extname(file)] });
  });
  await page.route("http://localhost:44232/**", async (route) => {
    const url = new URL(route.request().url());
    const headers = {
      "Access-Control-Allow-Origin": "*",
      "Accept-Ranges": "bytes",
    };
    if (url.searchParams.get("input")?.endsWith(".peaks.json")) {
      const width = Number(url.searchParams.get("width"));
      assert.ok(width > 0 && width <= 16384);
      assert.ok(Number(url.searchParams.get("pixels")) > 0 && Number(url.searchParams.get("left")) >= 0);
      return route.fulfill({
        headers, contentType: "application/octet-stream", body: Buffer.alloc(width + 1, 120)
      });
    }
    if (
      url.searchParams.get("input")?.endsWith(".png") ||
      url.pathname === "/api/trash-preview" ||
      url.pathname === "/api/thumbnail"
    ) {
      return route.fulfill({
        headers,
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"><rect width="16" height="9" fill="blue"/></svg>',
      });
    }
    if (
      url.pathname !== "/api/content" ||
      !url.searchParams.get("input")?.endsWith(".mp4")
    ) {
      return route.fulfill({
        headers,
        contentType: "application/json",
        body: "[]",
      });
    }
    const input = url.searchParams.get("input");
    const mp4 = input.endsWith("/long.mp4") || (extendedSession && input === session.filePath)
      ? longVideo : shortVideo;
    const range = /bytes=(\d+)-(\d*)/.exec(
      route.request().headers().range ?? "",
    );
    if (!range)
      return route.fulfill({ headers, contentType: "video/mp4", body: mp4 });
    const start = Number(range[1]);
    const end = range[2]
      ? Math.min(Number(range[2]), mp4.length - 1)
      : mp4.length - 1;
    return route.fulfill({
      status: 206,
      contentType: "video/mp4",
      body: mp4.subarray(start, end + 1),
      headers: {
        ...headers,
        "Content-Range": `bytes ${start}-${end}/${mp4.length}`,
      },
    });
  });
  await page.goto("http://editor.test/");
  await page.locator('[data-content-id="session"]').click();
  await page.waitForFunction(() => {
    const canvas = document.querySelector("canvas[height='49']");
    return canvas?.getContext("2d").getImageData(1, 24, 1, 1).data[3] === 255;
  });
  const player = page.locator("video").first();
  assert.equal(await player.evaluate((v) => new URL(v.src).searchParams.get("playback")), "1");
  const expectPausedAt = (time) =>
    page.waitForFunction(
      (t) => {
        const v = document.querySelector("video");
        return (
          v?.readyState >= 2 &&
          v.paused &&
          !v.seeking &&
          Math.abs(v.currentTime - t) < 0.01
        );
      },
      time,
      { timeout: 2000 },
    );
  const expectPlayingFrom = (start) =>
    page.waitForFunction(
      (t) => {
        const v = document.querySelector("video");
        return (
          !v.paused &&
          !v.seeking &&
          v.currentTime >= t - 0.01 &&
          v.currentTime < t + 0.5
        );
      },
      start,
      { timeout: 2000 },
    );
  const button = (name) =>
    page.getByRole("button", { name, exact: typeof name === "string" });
  const expectArrows = (count) => page.waitForFunction(
    (n) => [...document.querySelectorAll('[data-timeline-jump]')]
      .filter((el) => el.checkVisibility({ opacityProperty: true })).length === n,
    count, { timeout: 2000 },
  );
  const toolsMenu = page.getByRole("group", { name: "Video tools" });
  const toolAction = (name) =>
    toolsMenu.getByRole("button", { name, exact: true });
  let exportCount = 0;
  const lastExport = async () => {
    const message = await page.waitForFunction(
      (i) => window.testMessages.filter((m) => m.Method === "CreateClip")[i],
      exportCount++,
    );
    return (await message.jsonValue()).Parameters;
  };
  const seek = async (time) => {
    await page.waitForFunction(
      () => document.querySelector("video")?.readyState >= 2,
    );
    await player.evaluate(async (v, time) => {
      v.pause();
      if (v.currentTime === time && !v.seeking) return;
      const done = new Promise((resolve) =>
        v.addEventListener("seeked", resolve, { once: true }),
      );
      v.currentTime = time;
      await done;
    }, time);
  };
  const create = button(/^Create Clips?$/);
  const add = button("Add Segment");
  const options = button("Segment options");
  const speed = button("Change playback speed");
  await seek(0);
  await player.hover();
  for (const paused of [true, false]) {
    await speed.click();
    assert.equal(await speed.getAttribute("aria-expanded"), "true");
    await player.click();
    assert.equal(await speed.getAttribute("aria-expanded"), "false");
    assert.equal(await player.evaluate((video) => video.paused), paused);
    await player.click();
    assert.equal(await player.evaluate((video) => video.paused), !paused);
  }
  assert.equal(await button(/^Set (start|end) here/i).count(), 0);
  assert.equal(await button(/^Play segment/i).count(), 0);
  await seek(1.25);
  const [upload] = await Promise.all([
    page.waitForRequest((request) =>
      request.method() === "POST" && new URL(request.url()).pathname === "/api/screenshots"
    ),
    button("Save Frame as Screenshot").click(),
  ]);
  const capture = new URL(upload.url()).searchParams;
  assert.equal(capture.get("sourceVideoId"), session.id);
  assert.equal(capture.get("frameTime"), "1.25");
  assert.equal(upload.postDataBuffer().subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  await add.click();
  await create.click();
  const first = (await lastExport()).Segments[0];
  assert.equal(first.startTime, 1.25);
  assert.ok(first.endTime > first.startTime);
  assert.ok(Math.abs(first.firstFrameTime - 37 / 30) < 0.000002);
  assert.ok(Math.abs(first.lastFrameTime - 73 / 30) < 0.000002);

  for (const edge of ["start", "end"]) {
    const grip = page.getByLabel(`Resize segment ${edge}`, { exact: true });
    const jump = button(`Go to segment ${edge}`);
    const opposite = button(`Go to segment ${edge === "start" ? "end" : "start"}`);
    const opacity = (locator) => locator.evaluate((el) => getComputedStyle(el).opacity);
    const time = first[`${edge}Time`];
    await seek(8);
    await add.hover();
    const handle = await grip.boundingBox();
    const triangle = await jump.locator('[aria-hidden="true"]').boundingBox();
    const tipX = triangle.x + triangle.width / 2;
    await page.mouse.move(tipX, handle.y - 24);
    assert.equal(await opacity(jump), "0");
    await page.mouse.move(tipX, triangle.y + 2, { steps: 6 });
    assert.equal(await opacity(jump), "1", `Approaching segment ${edge} from above`);
    await expectArrows(1);
    await expectPausedAt(8);
    await page.mouse.click(tipX, triangle.y + 2);
    await expectPausedAt(time);
    await seek(8);
    await grip.hover({ position: { x: 7, y: 5 } });
    assert.equal(await opacity(jump), "1");
    assert.equal(await opacity(opposite), "0");
    assert.ok(Math.abs(tipX - (handle.x + handle.width / 2)) < 1);
    assert.ok(Math.abs(triangle.y + triangle.height - handle.y) < 1);
    await page.mouse.move(tipX, triangle.y + 2, { steps: 8 });
    assert.equal(await opacity(jump), "1");
    await expectPausedAt(8);
    await jump.click({ position: { x: 3, y: 8 } });
    await expectPausedAt(time);
    await seek(8);
    await player.evaluate((v) => v.play());
    await jump.click({ position: { x: 3, y: 8 } });
    await expectPlayingFrom(time);
  }
  await seek(8);

  const handle = await page
    .getByLabel("Resize segment end", { exact: true })
    .boundingBox();
  const track = await page.locator(".timeline-container").boundingBox();
  assert.ok(handle && track);
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  const shift = track.width / 12; // One second on the unzoomed 12-second fixture.
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + shift, y, { steps: 10 });
  await page.mouse.up();
  await create.click();
  const resized = (await lastExport()).Segments[0];
  assert.equal(resized.startTime, first.startTime);
  assert.ok(Math.abs(resized.endTime - first.endTime - 1) < 0.05);

  await seek(6);
  await add.click();
  await create.click();
  const separate = await lastExport();
  assert.equal(separate.OutputMode, "separate");
  assert.equal(separate.Segments.length, 2);
  assert.equal(separate.Segments[0].endTime, resized.endTime);
  assert.equal(separate.Segments[1].startTime, 6);

  // The corner alternates black/white at 30 fps. Check the decoded frame at
  // both a frame-aligned cut and a cut between two frame timestamps.
  for (const [segment, resume] of [
    [separate.Segments[1], () => page.keyboard.press("Space")],
    [resized, () => page.keyboard.press("k")],
    [separate.Segments[1], () => button("Play").click()],
  ]) {
    const end = segment.endTime;
    await seek(end - 0.2);
    await page.keyboard.press("k");
    await expectPausedAt(end);
    const white = await player.evaluate((v) => {
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.drawImage(v, 0, 0);
      return ctx.getImageData(4, 4, 1, 1).data[0] > 128;
    });
    assert.equal(white, (Math.ceil(end * 30 - 1e-8) - 1) % 2 === 1);
    await resume();
    await expectPlayingFrom(end + 0.15);
  }

  await seek(resized.startTime - 0.1);
  await page.keyboard.press("k");
  await player.evaluate((v) => (v.playbackRate = 4));
  await expectPlayingFrom(resized.endTime + 0.15);
  await player.evaluate((v) => (v.playbackRate = 1));

  await button("Settings").click();
  const pauseAtEnd = page.getByRole("checkbox", { name: /Pause at Segment End/ });
  assert.ok(await pauseAtEnd.isChecked());
  await pauseAtEnd.uncheck();
  await page.waitForFunction(() =>
    window.testMessages.some((m) =>
      m.Method === "UpdateSettings" && m.Parameters.pauseAtSegmentEnd === false
    )
  );
  await button("Full Sessions").click();
  await page.locator('[data-content-id="session"]').click();
  await seek(resized.endTime - 0.2);
  await page.keyboard.press("k");
  await expectPlayingFrom(resized.endTime + 0.15);
  await button("Settings").click();
  assert.equal(await pauseAtEnd.isChecked(), false);
  await pauseAtEnd.check();
  await button("Full Sessions").click();
  await page.locator('[data-content-id="session"]').click();
  await seek(8);

  await options.click();
  assert.ok(await page.getByRole("radio", { name: "Separate" }).isChecked());
  await page.getByRole("radio", { name: "Combined" }).check();
  await page.keyboard.press("Escape");
  assert.equal(await options.getAttribute("aria-expanded"), "false");
  await button("Clear").click();
  await page.locator("dialog:modal").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("dialog:modal").waitFor({ state: "hidden" });
  await create.click();
  const combined = await lastExport();
  assert.equal(combined.OutputMode, "combined");
  assert.deepEqual(combined.Segments, separate.Segments);

  // Simulate the backend announcing the exported clip and linking its excerpts in the source.
  const timeString = (t) =>
    new Date(Math.round(t * 1000)).toISOString().slice(11, 23);
  let offset = 0;
  const bookmarks = combined.Segments.map((segment, index) => {
    const bookmark = {
      id: 10 + index,
      type: "ClipSaved",
      mediaId: clip.id,
      time: timeString(segment.endTime),
      clipStart: timeString(segment.startTime),
      clipOffset: offset,
    };
    offset += segment.endTime - segment.startTime;
    return bookmark;
  });
  await page.evaluate(
    ({ session, bookmarks, clip, segments }) => {
      const emit = (method, content) =>
        window.dispatchEvent(
          new CustomEvent("websocket-message", { detail: { method, content } }),
        );
      emit("State", { content: [{ ...session, bookmarks }, clip] });
      emit("ClipProgress", {
        id: 42,
        progress: 100,
        clipIds: [clip.id],
        segments,
      });
    },
    { session, bookmarks, clip, segments: combined.Segments },
  );
  const marker = button(`Clip Saved at ${bookmarks[0].time}`);
  // The clip's bookmark and the segment end coincide. Only the hovered control gets an arrow.
  const endGrip = page.getByLabel("Resize segment end", { exact: true }).first();
  const endJump = button("Go to segment end").first();
  await endGrip.hover();
  await expectArrows(1);
  assert.equal(await endJump.evaluate((el) => getComputedStyle(el).opacity), "1");
  await endJump.focus();
  await marker.hover();
  await button(`Go to Clip Saved at ${bookmarks[0].time}`).waitFor();
  await expectArrows(1);
  await player.hover();
  await expectArrows(0);
  await marker.click();
  await button("Open Clip").waitFor();
  await page.keyboard.press("Escape");
  await button("Open Clip").waitFor({ state: "hidden" });
  await marker.click();
  assert.equal(await button("View created clip").count(), 0);
  await seek(4.5);
  await button("Open Clip").click();
  assert.equal(await button("Adjust cut").count(), 0);
  await button("Tools").click();
  assert.deepEqual(
    (await toolsMenu.getByRole("button").allTextContents()).slice(0, 2),
    ["Open Full Session", "Adjust cut"],
  );
  assert.ok(await toolAction("Adjust cut").isEnabled());
  assert.ok(await toolAction("Compress").isEnabled());
  const menuBounds = await toolsMenu.boundingBox();
  const toolsBounds = await button("Tools").boundingBox();
  assert.ok(menuBounds.y >= toolsBounds.y + toolsBounds.height);
  await toolAction("Compress").click();
  await toolsMenu.waitFor({ state: "hidden" });
  assert.ok(
    await page.evaluate(() =>
      window.testMessages.some(
        (m) => m.Method === "CompressVideo" && m.Parameters.Id === "clip",
      ),
    ),
  );
  await button("Copy").click();
  assert.ok(
    await page.evaluate(() =>
      window.testMessages.some(
        (m) =>
          m.Method === "CopyFileToClipboard" &&
          m.Parameters.FilePath === "X:/clip.mp4",
      ),
    ),
  );

  const copyRequest = await page.evaluate(() => window.testMessages.filter(m => m.Method === "CopyFileToClipboard").at(-1).Parameters);
  assert.equal(copyRequest.ContentId,"clip");
  await button("Copying…").waitFor();
  const copyReply = (requestId,copied) => page.evaluate(([requestId,copied]) => {
    window.dispatchEvent(new CustomEvent("websocket-message", {detail:{method:"FileCopyResult", content:{requestId,copied}}}));
  }, [requestId,copied]);
  await copyReply("obsolete",true);
  assert.equal(await button("Copied").count(),0);
  await copyReply(copyRequest.RequestId,false);
  await button("Copy").click();
  const retryCopy = await page.evaluate(() => window.testMessages.filter(m => m.Method === "CopyFileToClipboard").at(-1).Parameters);
  assert.notEqual(retryCopy.RequestId,copyRequest.RequestId);
  await copyReply(retryCopy.RequestId,true);
  await button("Copied").waitFor();

  const isPlayingFile = (file) =>
    page.waitForFunction((file) => {
      const src = document.querySelector("video")?.currentSrc;
      return src && new URL(src).searchParams.get("input") === file;
    }, file);
  await isPlayingFile("X:/clip.mp4");
  await player.hover();
  await button("Enter Fullscreen").click();
  await speed.click();
  await page.keyboard.press("Escape");
  assert.equal(await speed.getAttribute("aria-expanded"), "false");
  await button("Exit Fullscreen").waitFor();
  await page.keyboard.down("Escape");
  await button("Enter Fullscreen").waitFor();
  await page.keyboard.down("Escape"); // A held key must not also leave the clip.
  await page.keyboard.up("Escape");
  await isPlayingFile("X:/clip.mp4");
  await page.keyboard.press("Escape");
  await isPlayingFile("X:/source.mp4");
  await page.waitForFunction(() => {
    const video = document.querySelector("video");
    return video.paused && Math.abs(video.currentTime - 4.5) < 0.05;
  });
  // New segments cover 10% of the visible ruler. Zoom in to make a real
  // ~45 ms segment at the end, then zoom out to test the two adjacent targets.
  const zoomEnd = async (deltaY, steps) => {
    await page.locator(".timeline-wrapper").evaluate(async (el, { deltaY, steps }) => {
      const clientX = el.getBoundingClientRect().right - 3;
      for (let i = 0; i < steps; i++) {
        el.dispatchEvent(new WheelEvent("wheel", { deltaY, clientX, bubbles: true, cancelable: true }));
      }
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    }, { deltaY, steps });
  };
  await zoomEnd(-100, 18);
  await seek(11.96);
  await add.click();
  await zoomEnd(100, 19);
  const shortTrack = await page.locator(".timeline-container").boundingBox();
  for (const [edge, time] of [["start", 11.95], ["end", 12]]) {
    await seek(5);
    const x = shortTrack.x + Math.min(shortTrack.width - 2, shortTrack.width * time / 12);
    await page.mouse.move(x, shortTrack.y - 24);
    await page.mouse.move(x, shortTrack.y - 4, { steps: 6 });
    await expectArrows(1);
    const jump = button(`Go to segment ${edge}`).last();
    assert.equal(await jump.evaluate((el) => getComputedStyle(el).opacity), "1");
    await page.mouse.click(x, shortTrack.y - 4);
    await expectPausedAt(time);
  }
  await page.keyboard.press("Escape");
  await page.locator('[data-content-id="session"]').waitFor();

  // A previously selected combined output must survive a fresh player instance.
  await page.reload();
  await page.locator('[data-content-id="session"]').click();
  await options.click();
  assert.ok(await page.getByRole("radio", { name: "Combined" }).isChecked());
  await page.keyboard.press("Escape");

  // Two captures share the first timestamp, two are slightly apart, four share the last.
  const times = [
    "00:00:00",
    "00:00:00",
    "00:00:04.000",
    "00:00:04.016",
    "00:00:12",
    "00:00:12",
    "00:00:12",
    "00:00:12",
  ];
  await page.evaluate(
    ({ session, times }) => {
      const screenshots = times.map((_, id) => ({
        mediaId: String(id),
        selectionId: `00000000-0000-0000-0000-${String(id).padStart(12, "0")}`,
        ambiguousLink: id === 4,
        fileName: id + ".png",
        filePath: "X:/" + id + ".png",
        title: "Capture " + id,
        game: session.game,
        isImported: false,
        createdAt: session.createdAt,
        fileSizeBytes: 200,
      }));
      const bookmarks = times.map((time, id) => ({
        id,
        time,
        type: "ScreenshotSaved",
        mediaId: id === 3 ? undefined : String(id),
      }));
      // The session can receive markers out of chronological order.
      bookmarks.unshift(...bookmarks.splice(4, 1));
      bookmarks.push(
        {
          id: 31,
          time: "00:00:05.500",
          type: "Kill",
          highlightPadding: { before: 1.25, after: 2 },
        },
        { id: 32, time: "00:00:11", type: "Goal" },
        { id: 33, time: "00:00:03.125", type: "Manual" },
        { id: 25, time: "00:00:02", type: "ReplaySaved", mediaId: "replay" },
        { id: 26, time: "00:00:07", type: "ReplaySaved", mediaId: "replay" },
        { id: 27, time: "00:00:10", type: "ReplaySaved" },
        { id: 20, time: "00:00:08", type: "ScreenshotSaved" },
        {
          id: 21,
          time: "00:00:08",
          type: "ClipSaved",
          clipStart: "00:00:05.500",
        },
        { id: 28, time: "00:00:09", type: "ClipSaved", clipStart: "00:00:08" },
        {
          id: 22,
          time: "00:00:12",
          clipStart: "00:00:02",
          type: "ClipSaved",
          mediaId: "legacy-highlight",
        },
      );
      window.dispatchEvent(
        new CustomEvent("websocket-message", {
          detail: {
            method: "State",
            content: {
              content: [
                { ...session, bookmarks },
                {
                  ...session,
                  id: "replay",
                  type: "Buffer",
                  duration: "00:00:03.250",
                  filePath: "X:/replay.mp4",
                },
                { ...session, id: "legacy-highlight", type: "Highlight" },
              ],
              screenshots,
            },
          },
        }),
      );
    },
    { session, times },
  );
  await button("Tools").click();
  await toolAction("Create Highlight").click();
  assert.ok(
    await page.evaluate(() =>
      window.testMessages.some(
        (m) => m.Method === "CreateAiClip" && m.Parameters.Id === "session",
      ),
    ),
  );
  await seek(1);
  const openCapture = button(
    "Screenshot Saved at 00:00:04.000, 1 of 2",
  ).first();
  await openCapture.click();
  await expectPausedAt(4);
  await button("Open Screenshot").click();
  await page.getByRole("img", { name: "Capture 2", exact: true }).hover();
  await button("Next screenshot").click();
  await page.getByRole("img", { name: "Capture 4", exact: true }).hover();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await page.getByRole("img", { name: "Capture 1", exact: true }).waitFor();
  await button("Back").click();
  await expectPausedAt(4);
  await player.evaluate((video) => video.play());
  await openCapture.click();
  const openScreenshot = button("Open Screenshot");
  await openScreenshot.evaluate((action) => {
    action.addEventListener("click", () => {
      window.captureOpenedAt = document.querySelector("video").currentTime;
    }, { capture: true, once: true });
  });
  await openScreenshot.click();
  await page.keyboard.press("ArrowRight");
  await page.getByRole("img", { name: "Capture 4", exact: true }).waitFor();
  await button("Back").click();
  await page.waitForFunction(() => {
    const video = document.querySelector("video");
    return video && !video.paused && !video.seeking &&
      Math.abs(video.currentTime - window.captureOpenedAt) < 0.25;
  }, null, { timeout: 3000 });
  await seek(4);
  await openCapture.click();
  await button("Open Screenshot").click();
  const header = page.locator("header").filter({ has: button("Rename") });
  const screenshotTools = header.getByRole("button", { name: "Tools" });
  const screenshotMenu = page.getByRole("group", { name: "Screenshot tools" });
  assert.ok(
    (await screenshotTools.boundingBox()).x >
      (await header.getByRole("button", { name: "Delete" }).boundingBox()).x,
  );
  await screenshotTools.click();
  assert.ok(
    (await screenshotMenu.boundingBox()).y >=
      (await screenshotTools.boundingBox()).y +
        (await screenshotTools.boundingBox()).height,
  );
  assert.deepEqual(await screenshotMenu.getByRole("button").allTextContents(), [
    "Open Full Session",
  ]);
  await header.getByRole("button", { name: "Open File Location" }).click();
  assert.ok(
    await page.evaluate(() =>
      window.testMessages.some(
        (m) =>
          m.Method === "OpenFileLocation" &&
          m.Parameters.FilePath === "X:/2.png",
      ),
    ),
  );
  await screenshotTools.click();
  // Native popovers deliver "toggle" asynchronously. Let the menu receive
  // keyboard focus before testing Escape, or it can close the viewer itself.
  await screenshotMenu.locator(":focus").waitFor();
  await page.keyboard.press("Escape");
  await screenshotMenu.waitFor({ state: "hidden" });
  await screenshotTools.click();
  await screenshotMenu
    .getByRole("button", { name: "Open Full Session" })
    .click();
  await isPlayingFile("X:/source.mp4");
  // Wheel events can arrive several times before React paints. Check both the
  // cursor time and the marker's actual line tip throughout each zoom burst.
  const zoomError = await page.evaluate(async () => {
    const ruler = document.querySelector(".ticks-container");
    const scroller = ruler.parentElement;
    const cursor = scroller.clientWidth / 3;
    const initialWidth = ruler.getBoundingClientRect().width;
    let markerError = 0,
      cursorError = 0;
    function measure() {
      const bounds = ruler.getBoundingClientRect();
      const line = ruler.querySelector(
        'button[aria-label^="Screenshot Saved at 00:00:04.000"] line',
      );
      if (!line) return;
      const tip = new DOMPoint(
        line.x2.baseVal.value,
        line.y2.baseVal.value,
      ).matrixTransform(line.getScreenCTM());
      markerError = Math.max(
        markerError,
        Math.abs(tip.x - bounds.left - bounds.width / 3),
      );
      cursorError = Math.max(
        cursorError,
        Math.abs(
          scroller.scrollLeft + cursor - (bounds.width * cursor) / initialWidth,
        ),
      );
    }
    const observer = new MutationObserver(measure);
    observer.observe(ruler, { attributes: true, attributeFilter: ["style"] });
    for (const deltaY of [-100, -100, 100, -100, 100, 100, 100, 100]) {
      for (let i = 0; i < 3; i++) {
        scroller.dispatchEvent(
          new WheelEvent("wheel", {
            deltaY,
            clientX: scroller.getBoundingClientRect().left + cursor,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
      await new Promise(requestAnimationFrame);
      measure();
    }
    observer.disconnect();
    return { markerError, cursorError };
  });
  assert.ok(
    zoomError.markerError < 2 && zoomError.cursorError < 3,
    JSON.stringify(zoomError),
  );
  // Pan back and forth while the kill icon is pinned against the clock.
  // Sample inside the animation frame; waiting for idle hides a one-frame jump.
  const ruler = page.locator(".ticks-container");
  const zoomRuler = (deltaY) =>
    ruler.evaluate((r, dy) => {
      for (let i = 0; i < 5; i++) {
        r.parentElement.dispatchEvent(
          new WheelEvent("wheel", {
            deltaY: dy,
            clientX: r.parentElement.getBoundingClientRect().left + 5,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
    }, deltaY);
  await zoomRuler(-100);
  await page.waitForFunction(() => {
    const r = document.querySelector(".ticks-container");
    return r.offsetWidth > 2 * r.parentElement.clientWidth;
  });
  await ruler.evaluate((r) => {
    r.parentElement.scrollLeft = (r.offsetWidth * 5.5) / 12 - 55;
  });
  await page.waitForFunction(() => {
    const kill = document.querySelector(
      '.ticks-container [aria-label^="Kill at"]',
    );
    const clock = document.querySelector('[aria-label="Timeline timecode"]');
    return (
      Math.abs(
        kill.getBoundingClientRect().left - clock.getBoundingClientRect().right,
      ) < 1
    );
  });
  const pan = button("Move timeline view");
  const panBox = await pan.boundingBox();
  const panX = panBox.x + panBox.width / 2;
  await page.mouse.move(panX, panBox.y + panBox.height / 2);
  await page.mouse.down();
  const panSamples = await pan.evaluate(async (target, origin) => {
    const kill = document.querySelector(
      '.ticks-container [aria-label^="Kill at"]',
    );
    const clock = document.querySelector('[aria-label="Timeline timecode"]');
    const samples = [];
    for (const dx of [5, -5, 8, -8]) {
      await new Promise((resolve) =>
        requestAnimationFrame(() => {
          target.dispatchEvent(
            new PointerEvent("pointermove", {
              pointerId: 1,
              pointerType: "mouse",
              clientX: origin + dx,
              buttons: 1,
              bubbles: true,
            }),
          );
          samples.push({
            scroll: document.querySelector(".timeline-wrapper").scrollLeft,
            error:
              kill.getBoundingClientRect().left -
              clock.getBoundingClientRect().right,
          });
          resolve();
        }),
      );
    }
    return samples;
  }, panX);
  await page.mouse.up();
  assert.ok(
    panSamples[1].scroll < panSamples[0].scroll &&
      panSamples[2].scroll > panSamples[1].scroll,
  );
  assert.ok(
    panSamples.every((sample) => Math.abs(sample.error) < 1),
    JSON.stringify(panSamples),
  );
  await zoomRuler(100);
  const checkBand = async (label, start, end) => {
    const marker = button(label).first();
    await marker.hover();
    const edges = await marker.evaluate((el) => {
      const track = el.parentElement;
      const band = track
        .querySelector("span[aria-hidden].z-10")
        ?.getBoundingClientRect();
      if (!band) return null;
      const bounds = track.getBoundingClientRect();
      return [band.left, band.right].map(
        (x) => (12 * (x - bounds.left)) / bounds.width,
      );
    });
    assert.ok(
      edges &&
        Math.abs(edges[0] - start) < 0.002 &&
        Math.abs(edges[1] - end) < 0.002,
      JSON.stringify(edges),
    );
  };
  for (const fullscreen of [false, true]) {
    if (fullscreen) {
      await player.hover();
      await button("Enter Fullscreen").click();
    }
    for (const [id, seconds, name] of [
      [31, 5.5, "Kill"], [26, 7, "Replay Saved"], [28, 9, "Clip Saved"], [33, 3.125, "Manual"],
    ]) {
      // During the fullscreen transition the old, hidden SVG has no relative lengths.
      const icon = page.locator(`[data-bookmark-control="${id}"]:visible`).first();
      const point = await icon.evaluate((el) => {
        const line = el.querySelector("line");
        const tip = new DOMPoint(line.x2.baseVal.value, line.y2.baseVal.value).matrixTransform(line.getScreenCTM());
        return { x: tip.x, y: tip.y };
      });
      await seek(1);
      await page.mouse.move(point.x + 2, point.y + (fullscreen ? 4 : 25));
      const jump = button(new RegExp(`^Go to ${name} at `));
      await jump.waitFor();
      await expectArrows(1);
      await expectPausedAt(1);
      const glyph = await jump.locator("span").boundingBox();
      assert.ok(Math.abs(glyph.x + glyph.width / 2 - point.x) < 1);
      await jump.click();
      await expectPausedAt(seconds);
      assert.equal(await button(/^Open (Clip|Replay)$/).count(), 0);
      await seek(1);
      await player.evaluate((v) => v.play());
      await jump.click();
      await expectPlayingFrom(seconds);
      await player.hover();
      await expectArrows(0);
    }
    // These two icons share an instant. Hovering each identifies it without adding a second arrow.
    for (const [id, name] of [[20, "Screenshot Saved"], [21, "Clip Saved"]]) {
      const icon = page.locator(`[data-bookmark-control="${id}"]`).first();
      await icon.hover();
      await button(`Go to ${name} at 00:00:08`).waitFor();
      await expectArrows(1);
    }
    await player.hover();
    await expectArrows(0);
    const pairButton = (i) =>
      button(`Screenshot Saved at ${times[i]}, ${(i % 2) + 1} of 2`).first();
    await seek(2);
    for (let i = 0; i < 4; i++) {
      const marker = pairButton(i);
      if (i === 0) await marker.focus();
      else await marker.hover();
      const preview = page.getByRole("tooltip");
      const img = preview.locator("img");
      await img.evaluate((el) => el.decode());
      const url = new URL(await img.getAttribute("src"));
      assert.equal(
        url.searchParams.get("input"),
        i === 3 ? "X:/source.mp4" : `X:/${i}.png`,
      );
      if (i === 3) assert.equal(url.searchParams.get("time"), "4.016");
      assert.equal(await preview.innerText(), i < 2 ? "00:00" : "00:04");
      const footprint = await marker.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const track = el.parentElement.getBoundingClientRect();
        const line = el.querySelector("line");
        const tip = new DOMPoint(
          line.x2.baseVal.value,
          line.y2.baseVal.value,
        ).matrixTransform(line.getScreenCTM());
        const svg = line.ownerSVGElement.getBoundingClientRect();
        return {
          left: rect.left,
          start: track.left,
          width: track.width,
          tip: tip.x,
          tipInsideSvg: tip.x >= svg.left && tip.x <= svg.right,
        };
      });
      const seconds = Number(times[i].split(":").pop());
      assert.ok(
        footprint.tipInsideSvg,
        "The bookmark stem must fit inside its SVG",
      );
      assert.ok(
        Math.abs(
          footprint.tip - footprint.start - (footprint.width * seconds) / 12,
        ) < 1,
      );
      assert.ok(footprint.left >= footprint.start - 1);
      if (i % 2 === 1) {
        const previous = await pairButton(i - 1).boundingBox();
        assert.ok(footprint.left >= previous.x + previous.width + 2);
      }
      await marker.click();
      await expectPausedAt(seconds);
      if (i === 2) {
        const openScreenshot = button("Open Screenshot");
        assert.ok(
          await openScreenshot.evaluate((b) => b === document.activeElement),
        );
        await page.keyboard.press("Space");
        await expectPlayingFrom(seconds);
        await pairButton(0).click();
        await expectPlayingFrom(0);
        await page.keyboard.press("Space");
        assert.ok(await player.evaluate((v) => v.paused));
        await openScreenshot.waitFor();
      }
      await page.keyboard.press("Escape");
    }
    const clipMarker = button("Clip Saved at 00:00:08, 2 of 2").first();
    await clipMarker.waitFor();
    const replay = button("Replay Saved at 00:00:07").first();
    const expectBand = async (id) => {
      const shown = await replay.evaluate((el) =>
        [...el.parentElement.querySelectorAll("[data-bookmark-range]")].map(
          (band) => Number(band.dataset.bookmarkRange),
        ),
      );
      assert.deepEqual(shown, id === undefined ? [] : [id]);
    };
    await player.hover();
    await expectBand();
    await checkBand("Replay Saved at 00:00:02", 0, 2);
    await expectBand(25);
    await player.hover();
    await expectBand();
    const isolatedClip = button("Clip Saved at 00:00:09").first();
    await isolatedClip.focus();
    await expectBand(28);
    await page.keyboard.press("Tab");
    await expectBand();
    await seek(11);
    await checkBand("Replay Saved at 00:00:07", 3.75, 7);
    await expectBand(26);
    assert.ok(await player.evaluate((v) => v.paused && v.currentTime === 11));
    assert.match(
      await replay.getAttribute("title"),
      /00:03\.750 – 00:07\.000 \(00:03\.250\)/,
    );
    await replay.click();
    await expectPausedAt(3.75);
    await button("Open Replay").waitFor();
    await player.hover();
    await expectBand(26);
    await clipMarker.hover();
    await expectBand(21);
    await player.hover();
    await expectBand(26);
    await player.click();
    await expectBand(26);
    await expectPlayingFrom(3.75);
    await page.keyboard.press("k");
    await page.waitForFunction(() => document.querySelector("video").paused);
    await replay.click();
    const seekTrack = page.locator(
      fullscreen ? ".player-seek" : ".ticks-container",
    );
    await seekTrack.click({ position: { x: 40, y: fullscreen ? 8 : 2 } });
    await button("Open Replay").waitFor({ state: "hidden" });
    await page.waitForFunction(() => {
      const v = document.querySelector("video");
      return v.paused && !v.seeking && v.currentTime < 2;
    });
    await expectBand(26);
    await checkBand("Replay Saved at 00:00:02", 0, 2);
    await expectBand(25);
    await player.hover();
    await expectBand(26);
    if (!fullscreen) {
      await replay.click();
      await button("Open Replay").click();
      await isPlayingFile("X:/replay.mp4");
      await expectPausedAt(0);
      await button("Tools").click();
      assert.ok(await toolAction("Open Full Session").isEnabled());
      assert.equal(await toolAction("Compress").count(), 0);
      assert.equal(await toolAction("Open File Location").count(), 0);
      await button("Open File Location").click();
      assert.ok(
        await page.evaluate(() =>
          window.testMessages.some(
            (m) =>
              m.Method === "OpenFileLocation" &&
              m.Parameters.FilePath === "X:/replay.mp4",
          ),
        ),
      );
      await button("Tools").click();
      await page.keyboard.press("Escape");
      await toolsMenu.waitFor({ state: "hidden" });
      await isPlayingFile("X:/replay.mp4");
      await page.keyboard.press("Escape");
      await isPlayingFile("X:/source.mp4");
      await expectPausedAt(3.75);
    }
    await seek(11);
    await clipMarker.click();
    await expectPausedAt(5.5);
    await player.hover();
    await expectBand(21);
    await player.click();
    await expectBand(21);
    await expectPlayingFrom(5.5);
    await replay.click();
    await expectPlayingFrom(3.75);
    if (fullscreen) {
      await page.keyboard.press("Escape");
    } else {
      await button("Open Replay").click();
      await isPlayingFile("X:/replay.mp4");
      await button("Pause").first().click();
      await page.keyboard.press("Escape");
      await isPlayingFile("X:/source.mp4");
      await button("Play").first().waitFor();
      assert.ok(
        await player.evaluate((v) => v.paused && v.currentTime >= 3.75),
      );
    }
    assert.doesNotMatch(
      await button("Replay Saved at 00:00:10").first().getAttribute("title"),
      /–/,
    );
    assert.equal(await button(/Clip Saved at 00:00:12/).count(), 0);
    assert.equal(await button(/^\d+ bookmarks$/).count(), 0);
    await seek(1);
    await checkBand("Kill at 00:00:05.500", 4.25, 7.5);
    await button("Kill at 00:00:05.500").first().click();
    await expectPausedAt(4.25);
    await checkBand("Goal at 00:00:11", 8.5, 12);
    await player.hover();
    await expectBand(31);
    await button("Goal at 00:00:11").first().click();
    await player.hover();
    await expectPausedAt(8.5);
    await expectBand(32);
    const manual = button("Manual at 00:00:03.125").first();
    await manual.click();
    await expectPausedAt(3.125);
    await expectBand();
    await seek(1);
    await page.keyboard.press("Space");
    await expectPlayingFrom(1);
    const previousRate = await player.evaluate((v) => v.playbackRate);
    await player.evaluate((v) => (v.playbackRate = 1.5));
    await page.waitForFunction(
      () => localStorage.getItem("segra-playbackRate") === "1.5",
    );
    await page.keyboard.down("Space");
    await page.waitForFunction(
      () => document.querySelector("video").playbackRate === 2,
    );
    assert.ok(await player.evaluate((v) => !v.paused));
    assert.equal(
      await page.evaluate(() => localStorage.getItem("segra-playbackRate")),
      "1.5",
    );
    await page.keyboard.up("Space");
    await page.waitForFunction(
      () => document.querySelector("video").playbackRate === 1.5,
    );
    assert.ok(await player.evaluate((v) => !v.paused));
    await player.evaluate((v, rate) => (v.playbackRate = rate), previousRate);
    await manual.click();
    await expectPlayingFrom(3.125);
    await expectBand();
    let previousRight = 0;
    for (let i = 1; i <= 4; i++) {
      const capture = button(`Screenshot Saved at 00:00:12, ${i} of 4`).first();
      const rect = await capture.boundingBox();
      assert.ok(rect && rect.x >= previousRight);
      previousRight = rect.x + rect.width;
      await capture.hover();
      assert.equal(await page.getByRole("tooltip").innerText(), "00:12");
      await capture.click();
      await button("Open Screenshot").waitFor();
      await page.keyboard.press("Escape");
    }
  }
  await page.keyboard.press("Escape"); // Leave fullscreen.
  const ticks = page.locator(".ticks-container");
  const originalWidth = (await ticks.boundingBox()).width;
  await seek(4);
  await zoomRuler(-100);
  await page.waitForFunction(
    (w) => document.querySelector(".ticks-container").offsetWidth > w * 1.1,
    originalWidth,
  );
  await zoomRuler(100);
  await page.waitForFunction(
    (w) =>
      Math.abs(document.querySelector(".ticks-container").offsetWidth - w) < 1,
    originalWidth,
  );
  await page.evaluate(
    (source) =>
      window.dispatchEvent(
        new CustomEvent("websocket-message", {
          detail: {
            method: "State",
            content: {
              content: [
                {
                  ...source,
                  bookmarks: Array.from({ length: 80 }, (_, id) => ({
                    id,
                    type: "Manual",
                    time: "00:00:06",
                  })),
                },
              ],
            },
          },
        }),
      ),
    session,
  );
  const many = ticks.locator("button[data-bookmark-control]");
  await page.waitForFunction(
    () =>
      document.querySelectorAll(
        ".ticks-container button[data-bookmark-control]",
      ).length === 80,
  );
  assert.ok(
    await many.evaluateAll((markers) =>
      markers.every((marker) => {
        const rect = marker.getBoundingClientRect();
        return marker.contains(
          document.elementFromPoint(
            rect.x + rect.width / 2,
            rect.y + rect.height / 2,
          ),
        );
      }),
    ),
    "All 80 coincident markers must have independent hit targets",
  );
  assert.ok(
    await ticks.evaluate((ruler) => {
      const label = ruler.querySelector(":scope > div > span.absolute.text-xs");
      const icons = [
        ...ruler.querySelectorAll("button[data-bookmark-control]"),
      ];
      return (
        label &&
        icons.every(
          (icon) =>
            label.getBoundingClientRect().bottom <=
            icon.getBoundingClientRect().top,
        )
      );
    }),
    "Tick labels must stay above every row of icons",
  );
  await page.evaluate(
    (source) =>
      window.dispatchEvent(
        new CustomEvent("websocket-message", {
          detail: {
            method: "State",
            content: {
              content: [
                source,
                {
                  ...source,
                  id: "replay",
                  type: "Buffer",
                  duration: "00:00:03.250",
                },
                {
                  ...source,
                  id: "new-highlight",
                  type: "Highlight",
                  filePath: "X:/highlight.mp4",
                  bookmarks: [
                    { id: 31, time: "00:00:01", type: "Kill" },
                    {
                      id: 30,
                      time: "00:00:04",
                      type: "ReplaySaved",
                      mediaId: "replay",
                      inherited: true,
                    },
                  ],
                  sourceExcerpts: [
                    { sourceId: source.id, start: 5, end: 8, offset: 0 },
                    { sourceId: source.id, start: 1, end: 4, offset: 3 },
                  ],
                },
              ],
            },
          },
        }),
      ),
    session,
  );
  await button("Highlights").click();
  await page.locator('[data-content-id="new-highlight"]').click();
  await isPlayingFile("X:/highlight.mp4");
  await expectPausedAt(0);
  await checkBand("Kill at 00:00:01", 0, 3);
  await checkBand("Replay Saved at 00:00:04", 3, 4);
  await seek(10);
  await button("Replay Saved at 00:00:04").click();
  await expectPausedAt(3);
  await page.keyboard.press("Escape");
  await seek(4);
  assert.equal(await button("Adjust cut").count(), 0);
  await button("Tools").click();
  await toolAction("Adjust cut").click();
  await isPlayingFile("X:/source.mp4");
  await expectPausedAt(1);
  await page.keyboard.press("Escape");
  await isPlayingFile("X:/highlight.mp4");
  await seek(1.25);
  await button("Tools").click();
  await toolAction("Open Full Session").click();
  await isPlayingFile("X:/source.mp4");
  await page.waitForFunction(
    () => Math.abs(document.querySelector("video").currentTime - 6.25) < 0.25,
  );
  await button("Screenshots").click();
  await page.getByText("Identical images found. Bookmark not linked.").first().waitFor();
  await page.locator('img[src*="selection=00000000-0000-0000-0000-000000000000"]').first().waitFor({state:"attached"});
  const firstCapture = button("View screenshot Capture 0");
  const secondCapture = button("View screenshot Capture 1");
  const indicators = page.locator("[data-content-id] input[type=checkbox]");
  const firstIndicator = indicators.first();
  const selectionBar = page
    .locator("[data-marquee-ignore]")
    .filter({ hasText: "Selected" });
  const expectIndicatorOpacity = (value) =>
    page.waitForFunction(
      (opacity) => {
        const boxes = document.querySelectorAll(
          "[data-content-id] input[type=checkbox]",
        );
        return (
          boxes.length > 0 &&
          [...boxes].every((box) => getComputedStyle(box).opacity === opacity)
        );
      },
      value,
    );
  await expectIndicatorOpacity("0");
  await page.keyboard.down("Control");
  await expectIndicatorOpacity("1");
  await firstCapture.click();
  assert.equal(await firstIndicator.isChecked(), true);
  await firstCapture.click();
  assert.equal(await firstIndicator.isChecked(), false);
  await firstCapture.click();
  await secondCapture.click();
  await page.keyboard.up("Control");
  await expectIndicatorOpacity("1");
  await firstCapture.click();
  await expectIndicatorOpacity("0");
  await selectionBar.waitFor({ state: "hidden" });
  await page.keyboard.press("Control+a");
  assert.equal(
    await indicators.count(),
    await page.locator("[data-content-id] input:checked").count(),
  );
  await page.keyboard.press("Control+a");
  await expectIndicatorOpacity("0");
  await firstCapture.click({ modifiers: ["Control"] });
  await page.getByRole("button", { name: /All games/ }).click();
  await page
    .getByRole("option", { name: /Fixture/ })
    .getByRole("button")
    .click();
  await expectIndicatorOpacity("0");
  await page.keyboard.down("Control");
  await firstCapture.click();
  await secondCapture.click();
  await page.keyboard.up("Control");
  await page.getByText("2 Selected", { exact: true }).waitFor();
  await page.keyboard.press("Delete");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Cancel" })
    .click();
  await page.locator("dialog .modal-header").waitFor({ state: "detached" });
  assert.equal(
    await page.evaluate(
      () =>
        window.testMessages.filter(
          (m) => m.Method === "DeleteMultipleScreenshots",
        ).length,
    ),
    0,
  );
  await page.keyboard.press("Escape");
  const firstBox = await firstCapture.boundingBox();
  const secondBox = await secondCapture.boundingBox();
  await page.mouse.move(firstBox.x - 5, firstBox.y + 4);
  await page.mouse.down();
  await page.mouse.move(secondBox.x + 10, secondBox.y + 20, { steps: 5 });
  await expectIndicatorOpacity("1");
  await page.mouse.up();
  await page.getByText("2 Selected", { exact: true }).waitFor();
  await page.keyboard.press("Delete");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Delete" })
    .click();
  assert.deepEqual(
    await page.evaluate(() =>
      window.testMessages
        .filter((m) => m.Method === "DeleteMultipleScreenshots")
        .map((m) => m.Parameters.Keys.sort()),
    ),
    [["00000000-0000-0000-0000-000000000000", "00000000-0000-0000-0000-000000000001"]],
  );
  await checkRetimedPlayer(page, session, long => { extendedSession = long; });
  await checkLibraryUi(page, session);
  await checkTrashUi(page);
  await checkDeferredDeletion(page, session);
  await checkStorageUi(page);
  await checkCaptureFraming(page);
  await checkLiveEditor(page, session);
  await checkSegmentDrag(page, session);
  assert.deepEqual(errors, []);
  console.log(
    "Clip editor, bookmarks, playback, screenshot navigation and batch selection passed.",
  );
} finally {
  await browser?.close();
  await rm(directory, { recursive: true, force: true });
}
