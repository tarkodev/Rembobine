import assert from "node:assert/strict";

export async function checkLiveEditor(page, session) {
  const receive = (method, content) => page.evaluate(([method, content]) => {
    window.dispatchEvent(new CustomEvent("websocket-message", { detail: { method, content } }));
  }, [method, content]);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const sent = async (method, index = 0) => {
    const job = await page.waitForFunction(([method, index]) =>
      window.testMessages.filter(m => m.Method === method)[index], [method, index], {timeout: 5000});
    return (await job.jsonValue()).Parameters;
  };
  await page.goto("http://editor.test/");
  await page.locator('[data-content-id="session"]').waitFor();
  const file = {
    recoveryId: "interrupted", fileName: "interrupted.mp4", filePath: "X:/interrupted.mp4",
    type: "Session", typeLabel: "Full Session", fileSize: "2 MB", detectedGame: "Fixture",
  };
  const prompt = { files: [file], totalCount: 1 };
  await receive("RecoveryPrompt", prompt);
  await button("Recover a copy").click();
  assert.equal((await sent("RecoveryConfirm")).action, "recover");
  assert.ok(await button("Working…").isDisabled());
  await receive("RecoveryPrompt", { ...prompt, files: [{ ...file, working: true }] });
  await receive("RecoveryResult", { recoveryId: file.recoveryId, success: false, error: "No complete fragments" });
  await page.getByText("No complete fragments").waitFor();
  await button("Delete original").click();
  await page.getByText("Permanently delete the interrupted original?").waitFor();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await button("Retry recovery").click();
  assert.equal((await sent("RecoveryConfirm", 1)).action, "recover");
  await receive("RecoveryResult", { recoveryId: file.recoveryId, success: true });
  await page.locator("dialog .modal-header").waitFor({ state: "detached" });

  const pair = { ...file, recoveryId:"camera", tracked:true, camera:{name:"camera.mp4",paired:true} };
  await receive("RecoveryPrompt",{files:[pair],totalCount:1});
  await page.getByText(/A separate webcam copy/).waitFor();
  assert.equal(await button("Delete original").count(),0);
  await button("Not now").click();
  assert.equal((await sent("RecoveryConfirm", 2)).action,"skip");
  await receive("RecoveryResult",{recoveryId:pair.recoveryId,success:true});
  await page.locator("dialog .modal-header").waitFor({state:"detached"});
  const pending = { ...file, canIgnore:true };
  const normalSize = page.viewportSize();
  await page.setViewportSize({width:640,height:480});
  await receive("RecoveryPrompt",{files:[pending],totalCount:1});
  await button("Don’t ask again").waitFor();
  assert.equal(await button("Next recording").count(),0);
  assert.ok(await page.locator("dialog .modal-box").evaluate(n =>
    n.scrollWidth <= n.clientWidth && n.scrollHeight <= n.clientHeight));
  await receive("RecoveryPrompt",{files:[pending,pair],totalCount:2});
  await button("Next recording").click();
  assert.equal(await button("Don’t ask again").count(),0);
  await button("Previous recording").click();
  await button("Don’t ask again").click();
  const muted = await sent("RecoveryConfirm", 3);
  assert.equal(muted.action,"ignore");
  assert.equal(muted.recoveryId,file.recoveryId);
  await receive("RecoveryResult",{recoveryId:file.recoveryId,success:false,error:"Unable to save reminder"});
  await page.getByText("Unable to save reminder").waitFor();
  await button("Recover a copy").waitFor();
  await button("Don’t ask again").click();
  assert.equal((await sent("RecoveryConfirm", 4)).action,"ignore");
  await receive("RecoveryResult",{recoveryId:file.recoveryId,success:true});
  await page.getByText(/A separate webcam copy/).waitFor();
  await button("Close recovery").click();
  await page.locator("dialog .modal-header").waitFor({state:"detached"});
  await page.setViewportSize(normalSize);
  const game = { pid:1234, name:"Test game", waitingForWindow:true };
  await receive("State", { hasLoadedObs:true, runningGame:game, preRecording:null, recording:null });
  await page.getByText("No game window found").waitFor();
  await button("Retry Game").click();
  assert.equal((await sent("StartRunningGame")).Pid,game.pid);
  await receive("State",{runningGame:{...game,paused:true}});
  await page.getByText("Auto-recording paused").waitFor();
  await button("Resume Game").waitFor();
  await receive("State",{runningGame:null,preRecording:{game:game.name, status:"Waiting for window", detectedAt:new Date().toISOString()}});
  await page.getByText("No recording yet").waitFor();
  await button("Cancel").waitFor();
  await receive("State",{preRecording:null});
  const recording = { game: "Live example", fileName: "live", filePath: "X:/live.mp4",
    startTime: new Date().toISOString(), bookmarks: [], isUsingGameHook: true };
  await receive("State", { recording, content: [session] });
  const rec = page.getByText("REC", { exact: true });
  await rec.waitFor();
  // The preview is optional. Its visibility may change while recording continues.
  await receive("RecordingPreviewState", {enabled:true});
  const visibility = async (value, previous = 0) => {
    const message = await page.waitForFunction(([expected, after]) => {
      const current = window.testMessages.filter(m => m.Method === "RecordingPreviewVisibility").at(-1)?.Parameters;
      return current?.PreviewVisible === expected && current.PreviewRevision > after && current;
    }, [value, previous], {timeout:5000});
    return (await message.jsonValue()).PreviewRevision;
  };
  const setHidden = hidden => page.evaluate(value => {
    if (value) Object.defineProperty(document,"hidden",{value:true,configurable:true});
    else delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  },hidden);
  const started = await visibility(true);
  await setHidden(true);
  const hidden = await visibility(false, started);
  await receive("RecordingPreviewFrame", {jpegBase64:"dGVzdA=="});
  assert.equal(await page.locator("img[src^='data:image/jpeg;base64,dGVzdA']").count(),0);
  await setHidden(false);
  const shown = await visibility(true, hidden);
  await receive("RecordingPreviewState", {enabled:false});
  await visibility(false, shown);
  console.log("The live preview stops when hidden, ignores stale images and resumes on return.");
  await receive("State", { recording: {...recording, captureBlack:true}, content:[session] });
  const blackWarning = page.getByText("Black video detected. Check the live preview.");
  await blackWarning.waitFor();
  await receive("State", { recording, content:[session] });
  await blackWarning.waitFor({state:"hidden"});
  await receive("State", { recording: {...recording, captureUnavailable:true, replayUnavailable:true, outputAudio:"fallback"}, content: [session] });
  await page.getByText("Session active. Replay unavailable.").waitFor();
  await page.getByText(/Game video lost/).waitFor();
  await page.getByText("Desktop audio fallback active").waitFor();
  await page.getByText("Waiting for the game video to return.").waitFor();
  await receive("LiveThumbnailReady", {filePath:recording.filePath,available:true});
  await page.getByText("Waiting for the game video to return.").waitFor();
  await receive("State", { recording, content:[session] });
  await page.getByText(/Game video lost/).waitFor({state:"detached"});
  await receive("ReplayBufferNotReady",{ busy:true });
  await page.getByText(/No second replay started/).waitFor();
  await receive("ReplayBufferNotReady",{ busy:false });
  await page.getByText(/Waiting for new video/).waitFor();
  await receive("ReplayBufferSaveStarted",{ queued:true });
  await page.getByText(/Replay queued/).waitFor();
  await receive("ReplayBufferSaved",{ game:recording.game, recordingStart:recording.startTime, requestedLength:60, duration:49.01, delay:2.8 });
  await page.getByText("Replay saved · 49.0 s of 60 s · ended 2.8 s late").waitFor();
  await receive("LiveThumbnailReady", { filePath: recording.filePath, available: false });
  await page.getByText(/Preview is black/).waitFor();
  await receive("LiveThumbnailReady", { filePath: recording.filePath, available: true });
  await page.getByText(/Preview is black/).waitFor({state:"detached"});
  await receive("LiveThumbnailReady", {filePath:recording.filePath, available:true, issue:"unchanged", seconds:45});
  await page.getByText(/Sampled previews look unchanged over 45 s/).waitFor();
  await receive("LiveThumbnailReady", {filePath:recording.filePath, available:false, issue:"black", seconds:60});
  await page.getByText(/Sampled previews are near black over 60 s/).waitFor();
  await button("Hide for this session").click();
  await page.getByText(/Sampled previews/).waitFor({state:"detached"});
  await rec.click();
  const first = await sent("OpenRecordingSnapshot");
  await receive("RecordingSnapshotFailed", {requestId: first.requestId, message:"Not enough complete frames"});
  await page.getByText("Not enough complete frames").waitFor();
  await button("Retry").click();
  const second = await sent("OpenRecordingSnapshot",1);
  assert.notEqual(first.requestId, second.requestId);
  await receive("RecordingSnapshotReady", {requestId:first.requestId, session});
  const activeFile = { filePath: "X:/second.mp4", startSeconds: 97200, bookmarks: [] };
  const split = { ...recording, activeFile };
  await receive("State", { recording:split });
  const snapshot = {...session, ...recording, id:"live-test", type:"Session", filePath:activeFile.filePath, recordingStartedAt:"2026-01-03T08:01:00Z"};
  await receive("RecordingSnapshotReady", {requestId:second.requestId,session:snapshot});
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
  await page.locator("video").first().evaluate(async video => {
    video.pause();
    const done = new Promise(resolve => video.addEventListener("seeked",resolve,{once:true}));
    video.currentTime = 2.5;
    await done;
  });
  await receive("WaveformFailed", {id:snapshot.id, type:snapshot.type});
  await button("Retry waveform").click();
  assert.equal((await sent("RetryWaveform")).Id, snapshot.id);
  await receive("WaveformProgress", {id:snapshot.id, type:snapshot.type,percent:45});
  await page.getByText("Preparing audio waveform 45%").waitFor();
  await receive("WaveformCreated", {id:snapshot.id, type:snapshot.type});
  await button("Retry waveform").waitFor({state:"detached"});
  await button("Add bookmark").click();
  const edit = await sent("AddBookmark");
  assert.equal(edit.ContentId, snapshot.id);
  assert.equal(edit.TimeUs, 2500000);
  const marker = page.locator(`[data-bookmark-control="${edit.Id}"]`);
  assert.equal(await marker.count(),0);
  await receive("BookmarkEditResult",{contentId:snapshot.id,id:edit.Id,saved:false});
  await page.getByText("Could not save bookmark").waitFor();
  await button("Retry").click();
  assert.deepEqual(await sent("AddBookmark",1),edit);
  await receive("BookmarkEditResult",{contentId:snapshot.id,id:edit.Id,saved:true,bookmark:{id:edit.Id,type:"Manual",time:"00:00:02.5000000"}});
  await marker.waitFor();
  await button("Add Segment").click();
  // A new screenshot in a 27-hour recording must appear inside file two at
  // its local timestamp. Following its reverse link must not jump to the end.
  const mark = { id: 604, time: "00:00:04", type: "ScreenshotSaved", mediaId: "test-frame" };
  const photo = { mediaId: mark.mediaId, fileName: "second.png", filePath: "X:/second.png", title: "Split frame",
    game: recording.game, isImported: false, createdAt: session.createdAt, fileSizeBytes: 200 };
  await receive("State", { recording:{ ...split, bookmarks:[{ ...mark, time:"1.03:00:04" }],
    activeFile: { ...activeFile, bookmarks:[mark] } }, screenshots:[photo], content:[session] });
  await page.locator('[data-bookmark-control="604"]').first().click();
  await button("Open Screenshot").click();
  await page.getByRole("img", {name: "Split frame", exact: true}).waitFor();
  const views = () => page.evaluate(() => window.testMessages.filter(m => m.Method === "VideoViewState").at(-1).Parameters.Views);
  assert.deepEqual(await views(),[snapshot.filePath]);
  await button("Back").click();
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
  assert.deepEqual(await views(),[snapshot.filePath]);
  await page.locator('[data-bookmark-control="604"]').first().click();
  await button("Open Screenshot").click();
  await page.getByRole("img", {name: "Split frame", exact: true}).waitFor();
  await page.locator("header").getByRole("button", {name:"Tools"}).click();
  await button("Open Full Session").click();
  const linked = await sent("OpenRecordingSnapshot",2);
  assert.equal(linked.filePath, recording.filePath);
  assert.equal(linked.expectedFile, activeFile.filePath);
  assert.equal(linked.bookmarkTime, 97204);
  await receive("RecordingSnapshotReady", {requestId:linked.requestId,session:{...snapshot,id:"live-next",bookmarks:[mark]}});
  await page.waitForFunction(() => {
    const v = document.querySelector("video");
    return v?.readyState >= 2 && !v.seeking && v.currentTime >= 3.99 && v.currentTime < 4.5;
  });
  await page.keyboard.press("Escape");
  await page.getByRole("img", {name: "Split frame", exact: true}).waitFor();
  assert.deepEqual(await views(),[snapshot.filePath]);
  await button("Back").click();
  await page.waitForFunction(() => document.querySelector("video")?.currentSrc.includes("live=live-next"));
  await page.getByRole("button", {name:/^Create Clips?$/}).click();
  const draft = (await sent("CreateClip")).Segments[0];
  assert.equal(draft.contentId,"live-next");
  assert.equal(draft.startTime, 2.5);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.testMessages.filter(m => m.Method === "VideoViewState").at(-1).Parameters.Views.length === 0);
  console.log("Recovery acknowledgments, reconnect, live opens, waveform retry, view lifetime, bookmarks and split screenshot navigation passed.");
}
