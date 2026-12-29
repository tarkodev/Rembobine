import assert from "node:assert/strict";

export async function checkCaptureFraming(page) {
  const button = name => page.getByRole("button", { name, exact: true });
  const group = name => page.getByRole("group", { name, exact: true });
  const choice = (section, name) => section.getByRole("radio", { name, exact: true });
  const settings = () => page.evaluate(() =>
    window.testMessages.filter(m => m.Method === "UpdateSettings").at(-1).Parameters);
  const receive = (method, content) => page.evaluate(([method, content]) => {
    window.dispatchEvent(new CustomEvent("websocket-message", { detail: { method, content } }));
  }, [method, content]);
  await page.goto("http://editor.test/");
  await page.locator('[data-content-id="session"]').waitFor();
  await receive("Settings", { games: [
    { name: "Fixture", paths: ["X:/Fixture.exe"], record: false, qualityOverride: null },
    { name: "Other", paths: [], record: true },
  ] });
  await button("Settings").click();
  await button("Recording").click();
  const size = group("Video size").first();
  const framing = group("Framing").first();
  const gameSize = group("Video size").last();
  const gameFraming = group("Framing").last();
  assert.equal(await choice(size, "Dynamic").isChecked(), true);
  assert.equal(await choice(framing, "Fit").isChecked(), true);
  assert.equal(await page.getByText("Stretch 4:3 to 16:9").count(), 0);
  await receive("State", { recording: {
    game: "Fixture", fileName: "live", filePath: "X:/live.mp4",
    startTime: new Date().toISOString(), bookmarks: [], isUsingGameHook: true,
    startSettings: { canvasMode: "Dynamic", videoFraming: "Fit" },
  } });
  const pending = page.getByRole("heading", { name: "Video Settings" }).locator("..")
    .getByText("(applies to next recording)");
  await choice(size, "Native").check();
  await pending.waitFor();
  await choice(size, "Dynamic").check();
  await pending.waitFor({ state: "hidden" });
  await choice(framing, "Fill").check();
  await pending.waitFor();
  await receive("State", { recording: null });
  await pending.waitFor({ state: "hidden" });
  await choice(size, "Native").check();
  const first = await settings();
  assert.equal(first.canvasMode, "Native");
  assert.equal(first.videoFraming, "Fill");
  assert.equal("stretch4By3" in first, false);

  await button("Games").click();
  const card = page.getByRole("button", { name: /Fixture.*Manual/ });
  await card.click();
  await group("Video size").nth(1).waitFor();
  assert.equal(await choice(gameSize, "Use global (Native)").isChecked(), true);
  assert.equal(await choice(gameFraming, "Use global (Fill)").isChecked(), true);
  await choice(gameFraming, "Stretch").check();
  assert.equal((await settings()).games[0].videoFramingOverride, "Stretch");
  assert.equal((await settings()).games[0].canvasModeOverride ?? null, null);
  await choice(gameSize, "Dynamic").check();
  const both = await settings();
  assert.equal(both.games[0].canvasModeOverride, "Dynamic");
  assert.equal(both.games[0].videoFramingOverride, "Stretch");
  assert.equal(both.games[0].record, false);
  assert.equal(both.games[0].qualityOverride, null);
  assert.deepEqual(both.games[1], first.games[1]);
  assert.equal(both.canvasMode, "Native");
  assert.equal(both.videoFraming, "Fill");
  await choice(gameSize, "Use global (Native)").check();
  await choice(size, "Dynamic").check();
  await choice(framing, "Fit").check();
  assert.equal(await choice(gameSize, "Use global (Dynamic)").isChecked(), true);
  assert.equal(await choice(gameFraming, "Stretch").isChecked(), true);
  await choice(gameFraming, "Use global (Fit)").check();
  const reset = (await settings()).games[0];
  assert.equal(reset.canvasModeOverride, null);
  assert.equal(reset.videoFramingOverride, null);
  assert.equal(reset.record, false);
  await choice(gameFraming, "Fit").check();
  await choice(framing, "Stretch").check();
  assert.equal((await settings()).games[0].videoFramingOverride, "Fit");
  assert.equal(await choice(gameFraming, "Fit").isChecked(), true);
  assert.equal(await choice(gameFraming, "Use global (Stretch)").isChecked(), false);
  console.log("Global and per-game video size and framing controls passed.");
}
