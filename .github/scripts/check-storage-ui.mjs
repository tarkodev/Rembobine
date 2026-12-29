import assert from "node:assert/strict";

export async function checkStorageUi(page) {
  const receive = (method, content) => page.evaluate(([method, content]) => {
    window.dispatchEvent(new CustomEvent("websocket-message", { detail: { method, content } }));
  }, [method, content]);
  const button = name => page.getByRole("button", { name, exact: true });
  const radio = name => page.getByRole("radio", { name, exact: true });
  const calls = method => page.evaluate(m => window.testMessages.filter(x => x.Method === m).map(x => x.Parameters), method);
  const dialog = page.getByRole("dialog");
  await page.goto("http://editor.test/");
  await page.locator('[data-content-id="session"]').waitFor();
  await receive("State", { platform: "windows", contentFolderUsage: {
    sessionsBytes: 120 * 1024 ** 3, replayBuffersBytes: 0, clipsBytes: 0, highlightsBytes: 0, otherBytes: 0
  }});
  await receive("Settings", { storageLimit: 100, unlimitedStorage: false, manualDeleteMode: "Rembobine", trashRetentionDays: 7 });
  await button("Settings").click();
  await button("Storage").click();
  await button("Review recordings").click();
  await page.waitForFunction(() => window.testMessages.some(m => m.Method === "ReviewInterruptedRecordings"));
  await receive("RecoveryPrompt",{files:[],review:true,totalCount:0});
  await page.getByText("No interrupted recordings found.").waitFor();
  await button("Review recordings").click();
  const ignored = {
    recoveryId: "muted", fileName: "interrupted.mp4", filePath: "X:/interrupted.mp4",
    type: "Session", typeLabel: "Full Session", fileSize: "2 MB", detectedGame: "Fixture",
    canIgnore:true, ignored:true,
  };
  await receive("RecoveryPrompt",{files:[ignored],review:true,totalCount:1});
  await page.getByText(/Reminders are off for this file/).waitFor();
  await button("Turn reminders on").click();
  await page.waitForFunction(() => window.testMessages.some(m => m.Method === "RecoveryConfirm"));
  const request = (await calls("RecoveryConfirm")).at(-1);
  assert.equal(request.action,"remind");
  assert.equal(request.recoveryId,"muted");
  await receive("RecoveryResult",{recoveryId:"muted",success:true});
  await dialog.waitFor({state:"hidden"});
  const auto = radio("Clean up automatically");
  const stop = radio("Stop recording");
  const warn = radio("Warn only");
  const limit = page.getByRole("spinbutton", { name: "Storage limit in GiB" });
  await auto.waitFor();
  assert.equal(await auto.isChecked(),true);
  const sessions = bytes => receive("State", { contentFolderUsage: {
    sessionsBytes:bytes, replayBuffersBytes:0, clipsBytes:0, highlightsBytes:0, otherBytes:0
  }});
  await page.getByText("20% over limit",{exact:true}).waitFor();
  await sessions(100*1024**3);
  await page.getByText("100%",{exact:true}).waitFor();
  await sessions(100*1024**3+1);
  await page.getByText("<1% over limit",{exact:true}).waitFor();
  await sessions(120*1024**3);
  await warn.check();
  await limit.fill("90");
  await limit.press("Tab");
  await page.waitForFunction(() => window.testMessages.some(m => m.Method === "UpdateSettings" && m.Parameters.storageLimit === 90 && m.Parameters.storageLimitAction === "Warn"));
  await stop.check();
  await page.getByText("33% over limit",{exact:true}).waitFor();
  assert.equal((await calls("PreviewQuota")).length,0);
  assert.equal((await calls("UpdateSettings")).at(-1).storageLimitAction, "Stop");
  const unlimited = page.locator('input[name="unlimitedStorage"]');
  await unlimited.check();
  assert.equal(await warn.isDisabled(),true);
  await unlimited.uncheck();
  assert.equal(await stop.isChecked(),true);
  const plan = {required: 30*1024**3,freed:0,affected:[],reserve:1*1024**3};
  await auto.click();
  await dialog.getByText("Checking eligible recordings…").waitFor();
  const preview = (await calls("PreviewQuota")).at(-1);
  assert.equal(preview.limitGb,90);
  assert.equal(await button("Apply Limit").isDisabled(),true);
  await receive("QuotaPreview",{requestId:preview.requestId,plan});
  await dialog.getByText(/No recordings are eligible/).waitFor();
  await dialog.getByText(/No recordings will be deleted/).waitFor();
  assert.equal(await dialog.getByText(/permanently delete/).count(),0);
  assert.equal(await button("Apply Limit").isDisabled(),true);
  await button("Retry").click();
  await dialog.getByText("Checking eligible recordings…").waitFor();
  const retry = (await calls("PreviewQuota")).at(-1);
  const partial = {id:"partial",name:"Would not help",game:"Game",createdAt:"2026-01-01",size:10*1024**3,total:10*1024**3,bookmarks:1};
  await receive("QuotaPreview",{requestId:retry.requestId,plan:{...plan,freed:partial.size,affected:[partial]}});
  await dialog.getByText(/still be 20\.00 GiB over/).waitFor();
  assert.equal(await dialog.getByRole("listitem").count(),0);
  assert.equal(await button("Apply Limit").isDisabled(),true);
  await button("Cancel").click();
  await dialog.waitFor({state:"hidden"});
  assert.equal(await stop.isChecked(),true);
  await auto.click();
  await dialog.getByText("Checking eligible recordings…").waitFor();
  const second = (await calls("PreviewQuota")).at(-1);
  await receive("QuotaPreview",{requestId:preview.requestId,plan});
  assert.equal(await button("Apply Limit").isDisabled(),true);
  await receive("QuotaPreview",{requestId:second.requestId,plan:{...plan,required:0}});
  await dialog.getByText(/No recordings need to be removed/).waitFor();
  await button("Apply Limit").click();
  await dialog.getByText("Checking eligible recordings…").waitFor();
  const third = (await calls("PreviewQuota")).at(-1);
  const affected = [{id:"changed",name:"New recording",game:"Game",createdAt:"2026-01-01",size:plan.required,total:plan.required,bookmarks:2}];
  const possible = {...plan, freed:plan.required, affected};
  await receive("QuotaPreview",{requestId:third.requestId,plan:possible});
  await dialog.getByText(/affected recordings changed/).waitFor();
  await dialog.getByText("1 recording",{exact:true}).waitFor();
  await dialog.getByText(/bypassing Trash/).waitFor();
  assert.equal(await stop.isChecked(),true);
  await button("Apply Limit").click();
  await dialog.getByText("Checking eligible recordings…").waitFor();
  const fourth = (await calls("PreviewQuota")).at(-1);
  await receive("QuotaPreview",{requestId:fourth.requestId,plan:possible});
  await dialog.waitFor({state:"hidden"});
  assert.equal(await auto.isChecked(),true);
  const saved = (await calls("UpdateSettings")).at(-1);
  assert.equal(saved.storageLimitAction,"CleanUp");
  assert.equal(saved.manualDeleteMode,"Rembobine");
  assert.equal(saved.trashRetentionDays,7);
  // The meter may lag the recorder. Even a decrease above displayed usage
  // must wait for an actual measurement before enabling permanent cleanup.
  await receive("State", { contentFolderUsage: {
    sessionsBytes: 40*1024**3, replayBuffersBytes:0, clipsBytes:0, highlightsBytes:0, otherBytes:60*1024**3
  }});
  await page.getByText(/40.0 GiB of 90.0 GiB limit/).waitFor();
  await limit.fill("85");
  await limit.press("Tab");
  await dialog.getByText("Checking eligible recordings…").waitFor();
  assert.equal((await calls("PreviewQuota")).at(-1).limitGb,85);
  assert.equal((await calls("UpdateSettings")).at(-1).storageLimit,90);
  await button("Cancel").click();
  await dialog.waitFor({state:"hidden"});
  await page.setViewportSize({width:720,height:540});
  await warn.scrollIntoViewIfNeeded();
  assert.equal(await warn.evaluate(el => el.closest("fieldset").scrollWidth <= el.closest("fieldset").clientWidth + 1),true);
  await page.setViewportSize({width:1366,height:768});
  console.log("Three storage policies, unlimited mode, independent Trash, fresh preview and cancellation passed.");
}
