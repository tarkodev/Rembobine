import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

// Sparse frames give the real media element and editor a 54 h clock in about 1 MB.
export async function makeLongVideo(directory) {
  const file = join(directory, "long.mp4");
  execFileSync("ffmpeg", [
    "-loglevel", "error", "-f", "lavfi", "-i", "color=s=128x72:r=1/10:d=194400",
    "-c:v", "libx264", "-threads:v", "1", "-g", "1", "-bf", "0",
    "-video_track_timescale", "1000", "-movflags", "+faststart", file,
  ]);
  return readFile(file);
}

export async function checkSegmentDrag(page, session) {
  await page.setViewportSize({ width: 1366, height: 768 });
  const button = name => page.getByRole("button", { name, exact: true });
  const player = page.locator("video").first();
  const track = page.locator(".timeline-container");
  const width = () => track.evaluate(el => el.getBoundingClientRect().width);
  const preview = page.getByLabel("Segment preview", { exact: true });
  const start = 97975.82;
  let exports = 0;
  async function openSegment() {
    await page.goto("http://editor.test/");
    await page.locator('[data-content-id="session"]').waitFor();
    await page.evaluate(item => {
      window.dispatchEvent(new CustomEvent("websocket-message", {
        detail: { method: "State", content: { content: [item] } },
      }));
    }, { ...session, id: "long", fileName: "long", filePath: "X:/long.mp4", duration: "2.06:00:00" });
    await page.locator('[data-content-id="long"]').click();
    await page.waitForFunction(() => document.querySelector("video")?.duration === 194400);
    await player.evaluate((v, t) => { v.pause(); v.currentTime = t; }, start);
    await page.waitForFunction(t => {
      const v = document.querySelector("video");
      return !v.seeking && Math.abs(v.currentTime - t) < 0.001;
    }, start);
    await button("Add Segment").click();
    await page.getByLabel("Resize segment end", { exact: true }).waitFor();
    exports = 0;
    return width();
  }

  async function exported() {
    await button("Create Clip").click();
    const result = await page.waitForFunction(i =>
      window.testMessages.filter(m => m.Method === "CreateClip")[i]?.Parameters.Segments[0],
      exports++, { timeout: 8000 });
    const { startTime, endTime } = await result.jsonValue();
    return [startTime, endTime];
  }
  async function grab(edge, offset, delta, dy = 0) {
    const grip = page.getByLabel("Resize segment " + edge, { exact: true });
    const box = await grip.boundingBox();
    const x = Math.round(box.x + offset), y = Math.round(box.y + box.height / 2);
    assert.ok(await grip.evaluate((el, [x, y]) =>
      el.contains(document.elementFromPoint(x, y)), [x, y]));
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + delta, y + dy, { steps: 4 });
  }

  const original = [start, start + 30];
  const initialWidth = await openSegment();
  for (const [edge, offset, dx] of [["end", 4, 4], ["end", 10, 4], ["end", 16, 4], ["start", 10, -6]]) {
    await grab(edge, offset, dx);
    await page.mouse.up();
    assert.equal(await width(), initialWidth);
    assert.equal(await player.evaluate(v => v.currentTime), start);
    assert.deepEqual(await exported(), original);
  }
  for (const cancel of ["escape", "blur"]) {
    await grab("end", 10, 14, -90); // The captured pointer can leave the track.
    await preview.waitFor();
    assert.ok(await width() > initialWidth);
    if (cancel === "escape") await page.keyboard.press("Escape");
    else await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await page.mouse.up();
    await preview.waitFor({ state: "hidden" });
    assert.equal(await width(), initialWidth);
    assert.equal(await player.evaluate(v => v.currentTime), start);
    assert.deepEqual(await exported(), original);
  }
  const ends = [];
  for (const offset of [4, 16]) {
    if (ends.length) await openSegment();
    await grab("end", offset, 14);
    await preview.waitFor();
    await page.mouse.up();
    const [left, right] = await exported();
    assert.equal(left, start);
    assert.ok(right > original[1] && right < original[1] + 4);
    assert.equal(await player.evaluate(v => v.currentTime), start);
    ends.push(right);
  }
  assert.equal(ends[0], ends[1]);

  const scale = (await width()) / 194400;
  await grab("start", 6, 12);
  await page.mouse.up();
  const [left, right] = await exported();
  assert.ok(Math.abs(left - start - 12 / scale) < 0.00001);
  assert.equal(right, ends[0]);
  assert.ok(Math.abs(await player.evaluate(v => v.currentTime) - left) < 0.001);

  const body = await track.locator(".cursor-move").boundingBox();
  const x = Math.round(body.x + body.width / 2), y = Math.round(body.y + body.height / 2);
  for (const dx of [4, 20]) {
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.mouse.move(x + dx,y,{ steps: 3 });
    await page.mouse.up();
    const [a, b] = await exported();
    assert.ok(Math.abs((b-a) - (right-left)) < 0.00001);
    assert.ok(Math.abs(a-left - (dx === 4 ? 0 : dx / scale)) < 0.00001);
  }
  await openSegment();
  await page.keyboard.down("Shift");
  await grab("end", 10, 14);
  await page.mouse.up();
  await page.keyboard.up("Shift");
  assert.equal(await width(), initialWidth);
  const [coarseStart, coarseEnd] = await exported();
  assert.equal(coarseStart, start);
  assert.ok(Math.abs(coarseEnd - original[1] - (14 * 194400) / initialWidth) < 0.00001);
  console.log("54 h segment grips, precise movement, click tolerance, Escape, blur, Shift and drag outside the ruler passed.");
}
