import assert from "node:assert/strict";

// Serve a different MP4 at the same path while the original player is paused.
export async function checkRetimedPlayer(page, session, useLongFile) {
  await page.goto("http://editor.test/");
  await page.locator('[data-content-id="session"]').click();
  const player = page.locator("video").first();
  const ready = (duration, time) => page.waitForFunction(([d, t]) => {
    const v = document.querySelector("video");
    return v?.duration === d && v.paused && !v.seeking && Math.abs(v.currentTime - t) < 0.02;
  }, [duration, time]);
  async function replace(long, time) {
    useLongFile(long);
    await page.evaluate(([item, long]) => {
      const notify = (method, content) =>
        window.dispatchEvent(new CustomEvent("websocket-message", {detail: {method, content}}));
      notify("VideoFileRewritten", {id: item.id, retimed: true});
      notify("State", {content: [long ? {...item, duration: "2.06:00:00", libraryRevision: "long"} : item]});
    }, [session, long]);
    await ready(long ? 194400 : 12, time);
  }
  await page.waitForFunction(() => document.querySelector("video")?.duration === 12);
  await player.evaluate(v => { v.pause(); v.currentTime = 5; });
  await ready(12, 5);
  const add = page.getByTitle("Add Segment", {exact:true});
  const create = page.getByRole("button", {name:/^Create Clips?$/});
  await add.click();
  await replace(true, 5);
  await page.getByText("00:05 / 54:00:00", {exact: true}).waitFor();
  await page.getByText(/Video duration changed/).waitFor();
  assert.equal(await create.isDisabled(),true);
  await page.getByRole("button",{name:"Use these times",exact:true}).click();
  assert.equal(await create.isDisabled(),false);
  await player.evaluate(v => { v.currentTime = 97975.82; });
  await ready(194400, 97975.82);
  await add.click();
  await replace(false, 12);
  await page.getByText("00:12 / 00:12", {exact: true}).waitFor();
  assert.equal(await page.locator("video").count(), 1);
  await page.getByText(/Outside the new duration/).waitFor();
  assert.equal(await create.isDisabled(),true);
  assert.equal(await page.getByRole("button",{name:"Use these times",exact:true}).count(),1);
  await page.getByRole("button",{name:"Use these times",exact:true}).click();
  assert.equal(await create.isDisabled(),true);
  await page.getByRole("button",{name:"Remove segment",exact:true}).click();
  const confirm = page.getByRole("dialog").getByRole("button",{name:"Delete",exact:true});
  if (await confirm.count()) await confirm.click();
  await page.getByText(/Video duration changed/).waitFor({state:"hidden"});
  await create.click();
  await page.waitForFunction(() => window.testMessages.some(m => m.Method === "CreateClip"));
  const exported = await page.evaluate(() => window.testMessages.filter(m => m.Method === "CreateClip"));
  assert.equal(exported.length,1);
  assert.equal(exported[0].Parameters.Segments.length,1);
  assert.ok(exported[0].Parameters.Segments[0].endTime <= 12);
  console.log("The editor blocked old 54 h ranges and preserved the separately reviewed selection.");
  console.log("The open player kept its position on extension and clamped it on shortening.");
}

export async function checkLibraryUi(page, session) {
  const receive = (method, content) => page.evaluate(([method, content]) => {
    window.dispatchEvent(new CustomEvent("websocket-message", { detail: { method, content } }));
  }, [method, content]);
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto("http://editor.test/");
  const originalCard = page.locator('[data-content-id="session"]');
  await originalCard.getByText("00:12", {exact:true}).waitFor();
  await receive("State",{content:[{...session, duration:"2.06:00:00", libraryRevision:"retimed"}]});
  await originalCard.getByText("54:00:00", {exact:true}).waitFor();
  const thumb = await originalCard.locator('img[alt="thumbnail"]').getAttribute("src");
  assert.equal(new URL(thumb).searchParams.get("revision"), "retimed");
  assert.equal(await originalCard.count(), 1);
  await receive("State",{content:[session]});
  await originalCard.getByText("00:12", {exact:true}).waitFor();
  await receive("State",{installedOBSVersion:"33.0.3-segra",availableOBSVersions:[{version:"33.0.0"}]});
  await receive("AppVersion",{canSelfUpdate:false,localBuild:true,revision:"0123456789",segraVersion:"v2.1.0-beta.2"});
  await button("Settings").click();
  await page.getByText("Rembobine · Local build · 0123456789").waitFor();
  await page.getByText("Upstream v2.1.0-beta.2").waitFor();
  await page.getByText("OBS 33.0.3", {exact:true}).waitFor();
  assert.equal(await page.getByText("OBS Version",{exact:true}).count(),0);
  await page.getByText("npm run upstream",{exact:true}).waitFor();
  assert.equal(await button("Check for Updates").count(),0);
  assert.equal(await page.getByText(/through Flatpak/).count(),0);
  await receive("AppVersion",{canSelfUpdate:false,localBuild:false});
  await page.getByText(/through Flatpak/).waitFor();
  await receive("AppVersion",{canSelfUpdate:true,localBuild:false});
  await button("Check for Updates").waitFor();
  // Keep the VBR target, ceiling and memory estimate consistent for game overrides.
  const quality = {
    preset:"custom", resolution:"1080p", frameRate:60, rateControl:"VBR", encoder:"gpu",
    codec:null, bitrate:30, minBitrate:15, maxBitrate:40, cqLevel:20, crfValue:23,
  };
  const game = {
    name:"Rate fixture", paths:[], record:true, qualityOverride:{...quality, maxBitrate:20},
    recordingModeOverride:{recordingMode:"Hybrid",replayBufferDuration:60,replayBufferMaxSize:100},
  };
  const examples = [
    {...session, game:game.name, duration:"00:00:10", fileSizeKb:10240},
    {...session, id:"second", game:game.name, duration:"00:00:10", fileSizeKb:30720},
    {...session, id:"other", game:"Other", duration:"00:00:10", fileSizeKb:40960},
    {...session, id:"import", isImported:true, game:game.name, fileSizeKb:10000000},
    {...session, id:"clip", type:"Clip", game:game.name, fileSizeKb:10000000},
    {...session, id:"compressed", compressed:true, game:game.name, fileSizeKb:10000000},
  ];
  await receive("State",{content:examples,presetMaxBitrates:{low:15,standard:40,high:70}});
  await receive("Settings",{
    videoQualityPreset:"custom", recordingMode:"Hybrid", rateControl:"VBR",minBitrate:15,
    maxBitrate:40, replayBufferDuration:60, replayBufferMaxSize:1000, games:[game],
  });
  const globalEstimate=page.getByRole("status",{name:"Replay estimate"});
  const gameEstimate=page.getByRole("status",{name:"Game replay estimate"});
  await globalEstimate.getByText(/40 Mbps.*287 MiB/).waitFor();
  await globalEstimate.getByText(/3 original recordings.*180 MiB.*240 MiB/).waitFor();
  assert.equal(await globalEstimate.getByText(/may shorten/).count(),0);
  const target=page.getByRole("spinbutton",{name:"Target Bitrate",exact:true});
  const ceiling=page.getByRole("spinbutton",{name:"Maximum Bitrate",exact:true});
  await target.fill("20"); await target.press("Tab");
  await page.getByText(/about 9.0 GB per hour/).waitFor();
  assert.equal(await ceiling.inputValue(),"40");
  await page.locator("#replayBufferDuration").fill("600");
  await globalEstimate.getByText(/may shorten/).waitFor();
  await page.locator("#replayBufferDuration").press("Tab");
  await page.locator("#replayBufferMaxSize").fill("3000");
  await globalEstimate.getByText(/may shorten/).waitFor({state:"detached"});
  await page.locator("#replayBufferMaxSize").press("Tab");
  await page.waitForFunction(()=>window.testMessages.some(x=>x.Method==="UpdateSettings" &&
    x.Parameters.minBitrate===20 && x.Parameters.maxBitrate===40 &&
    x.Parameters.replayBufferDuration===600 && x.Parameters.replayBufferMaxSize===3000));
  await page.getByRole("button",{name:/Rate fixture/}).first().click();
  await gameEstimate.getByText(/2 original recordings of this game.*120 MiB.*180 MiB/).waitFor();
  await gameEstimate.getByText(/20 Mbps.*144 MiB/).waitFor();
  await gameEstimate.getByText(/may shorten/).waitFor();
  assert.equal(await page.getByText("Minimum Bitrate",{exact:true}).count(),0);
  await page.waitForFunction(()=>document.querySelectorAll('input[id$="replayBufferDuration"]').length===2);
  assert.equal(await target.count(),2);
  const perGame = page.locator("div.space-y-4").filter({has:gameEstimate}).last();
  const gameTarget = perGame.getByRole("spinbutton",{name:"Target Bitrate",exact:true});
  await gameTarget.fill("25");
  await gameTarget.press("Enter");
  await gameEstimate.getByText(/25 Mbps.*179 MiB/).waitFor();
  await page.waitForFunction(()=>window.testMessages.some(x=>x.Method==="UpdateSettings" &&
    x.Parameters.minBitrate===20 && x.Parameters.maxBitrate===40 &&
    x.Parameters.games[0]?.qualityOverride.minBitrate===25 && x.Parameters.games[0]?.qualityOverride.maxBitrate===25));
  const gameCeiling = perGame.getByRole("spinbutton",{name:"Maximum Bitrate",exact:true});
  await gameCeiling.fill("18");
  await gameCeiling.press("Enter");
  await gameEstimate.getByText(/18 Mbps.*129 MiB/).waitFor();
  await page.waitForFunction(()=>window.testMessages.some(x=>x.Method==="UpdateSettings" &&
    x.Parameters.minBitrate===20 && x.Parameters.maxBitrate===40 &&
    x.Parameters.games[0]?.qualityOverride.minBitrate===18 && x.Parameters.games[0]?.qualityOverride.maxBitrate===18));
  await page.waitForFunction(el=>el.value==="18",await gameTarget.elementHandle());
  await globalEstimate.getByText(/40 Mbps.*2[,\s]?862 MiB/).waitFor();
  await page.locator("#game-replayBufferDuration").fill("1");
  await page.locator("#game-replayBufferDuration").press("Enter");
  await page.waitForFunction(()=>window.testMessages.some(x=>x.Method==="UpdateSettings" &&
    x.Parameters.replayBufferDuration===600 && x.Parameters.games[0]?.recordingModeOverride.replayBufferDuration===5));
  assert.equal(await page.locator("#game-replayBufferDuration").inputValue(),"5");
  await gameEstimate.getByText(/may shorten/).waitFor({state:"detached"});
  assert.equal(await page.locator("#replayBufferDuration").inputValue(),"600");
  await receive("Settings",{games:[{...game,qualityOverride:{...quality,preset:"high",maxBitrate:1}}]});
  await gameEstimate.getByText(/70 Mbps.*501 MiB/).waitFor();
  await receive("State",{presetMaxBitrates:{low:20,standard:50,high:90}});
  await gameEstimate.getByText(/90 Mbps.*644 MiB/).waitFor();
  await receive("Settings",{games:[{...game,recordingModeOverride:null}]});
  await gameEstimate.getByText(/Global buffer settings apply here/).waitFor();
  console.log("Global and per-game bitrates, buffer estimates, presets and excluded samples passed.");
  await receive("State", { content: [], screenshots: [] });
  await receive("Settings", {
    recordingMode: "Hybrid", autoRecordGames: true, enableAi: true,
    autoGenerateHighlights: true, replayBufferDuration: 60,
  });
  for (const [view, message] of [
    ["Full Sessions", "Rembobine records supported games"],
    ["Replay Buffers", "Rembobine keeps up to"],
    ["Highlights", "Rembobine bookmarks your kills"],
  ]) {
    await button(view).click();
    await page.getByText(message).waitFor();
  }
  await button("Full Sessions").click();
  await receive("Settings",{confirmBeforeDeleting:false});
  const screenshots = [0,1].map(n=>({
    fileName: n+".png",filePath:"X:/"+n+".png",game:session.game,title:"Capture "+n,
    selectionId:"00000000-0000-0000-0000-00000000000"+n, createdAt:session.createdAt,fileSizeBytes:200,isImported:false
  }));
  await receive("State",{content:[{...session,protectFromCleanup:true},{...session,id:"other",filePath:"X:/other.mp4",title:"Other match"}], screenshots});
  const dialog=page.getByRole("dialog");
  const calls = (method) => page.evaluate(m=>window.testMessages.filter(x=>x.Method===m).map(x=>x.Parameters),method);
  for(const [section, method, ids] of [
    ["Full Sessions","DeleteMultipleContent",["session","other"]],
    ["Screenshots","DeleteMultipleScreenshots",screenshots.map(s=>s.selectionId)]
  ]) {
    await button(section).click();
    const card = page.locator('[data-content-id="'+ids[0]+'"]');
    await card.click({modifiers:["Control"]});
    await page.getByText("1 Selected",{exact:true}).waitFor();
    await page.keyboard.press("Delete");
    await dialog.getByText("This action cannot be undone.").waitFor();
    if(section==="Full Sessions") await dialog.getByText(/Protected from automatic cleanup: 1/).waitFor();
    assert.deepEqual(await calls(method),[]);
    await dialog.getByRole("button",{name:"Cancel"}).click();
    await dialog.waitFor({state:"hidden"});
    await page.keyboard.press("Control+a");
    await page.getByText("2 Selected",{exact:true}).waitFor();
    await page.locator("[data-marquee-ignore]").filter({hasText:"Selected"}).getByRole("button",{name:"Delete",exact:true}).click();
    await dialog.getByRole("button",{name:"Delete"}).click();
    await dialog.waitFor({state:"hidden"});
    const requests = await calls(method);
    assert.equal(requests.length,1);
    assert.deepEqual((requests[0].Ids ?? requests[0].Keys).sort(),[...ids].sort());
    await receive(method+"Result",{deleted:[ids[0]],failed:[ids[1]]});
    await page.getByText("1 Selected",{exact:true}).waitFor();
    await button("Retry delete").click();
    await dialog.getByRole("button",{name:"Delete"}).click();
    await dialog.waitFor({state:"hidden"});
    const retry = (await calls(method))[1];
    assert.deepEqual(retry.Ids ?? retry.Keys,[ids[1]]);
    await receive(method+"Result",{deleted:[ids[1]],failed:[]});
    await page.getByText("1 Selected",{exact:true}).waitFor({state:"hidden"});
    await card.click();
    const header = page.locator("header").filter({has:button("Rename")});
    await header.getByRole("button",{name:"Delete",exact:true}).click();
    await header.getByRole("button",{name:"Confirm",exact:true}).waitFor();
    assert.deepEqual(await calls(section==="Screenshots"?"DeleteScreenshot":"DeleteContent"),[]);
    await page.keyboard.press("Escape");
    await header.getByRole("button",{name:"Delete",exact:true}).waitFor();
    await button("Back").click();
    const isVideo = section==="Full Sessions";
    const single = isVideo ? "DeleteContent" : "DeleteScreenshot";
    const openMenu = async (id) => {
      const row = page.locator('[data-content-id="'+id+'"]');
      await row.hover();
      await row.getByLabel(isVideo ? "Video actions" : "Screenshot actions").first().click();
      await page.getByRole("button",{name:"Delete",exact:true}).filter({visible:true}).last().click();
    };
    if (isVideo) {
      await openMenu(ids[0]);
      await dialog.getByText(/Protected from automatic cleanup/).waitFor();
      await dialog.getByRole("button",{name:"Cancel"}).click();
      await dialog.waitFor({state:"hidden"});
    }
    await receive("Settings",{confirmBeforeDeleting:true});
    await openMenu(ids[1]);
    await dialog.getByRole("button",{name:"Cancel"}).click();
    await dialog.waitFor({state:"hidden"});
    assert.deepEqual(await calls(single),[]);
    await receive("Settings",{confirmBeforeDeleting:false});
    await openMenu(ids[1]);
    await page.waitForFunction(method => window.testMessages.some(m=>m.Method===method),single);
    assert.equal((await calls(single)).length,1);
  }
  console.log("Selections, keyboard confirmation, viewer cancellation and partial retry passed with quick delete on.");
  await page.goto("http://editor.test/");
  // Direct fixture events bypass the WebSocket provider's startup queue.
  // Wait for React to mount before replacing the initial 1 MiB session.
  await originalCard.waitFor();
  await receive("Settings",{copyCompressSizesMb:[1,3,5]});
  await receive("State",{content:[{...session,fileSizeKb:4096,audioTrackNames:["Full Mix","Game"]}]});
  await button("Full Sessions").click();
  await page.locator('[data-content-id="session"]').click();
  await page.setViewportSize({width:640,height:480});
  const compressedCopy = button("Copy as compressed file");
  await compressedCopy.click();
  const copyPanel = page.getByRole("group",{name:"Compressed copy"});
  await copyPanel.getByText("Source 4.00 MiB").waitFor();
  assert.equal(await button("5 MiB").count(),0);
  assert.equal(await copyPanel.getByLabel("Audio in copy").inputValue(),"0");
  assert.ok(await copyPanel.evaluate(el=>{
    const r=el.getBoundingClientRect();
    return r.x>=0 && r.y>=0 && r.right<=innerWidth && r.bottom<=innerHeight;
  }),"Compressed copy panel clipped on a narrow screen");
  await page.keyboard.press("Escape");
  await copyPanel.waitFor({state:"detached"});
  await compressedCopy.click();
  await copyPanel.getByLabel("Audio in copy").selectOption("1");
  await button("1 MiB").click();
  const copyMethod = "CopyCompressedFileToClipboard";
  const progress = (job,payload)=>receive("ClipboardCompressionProgress",{filePath:session.filePath,requestId:job.RequestId,...payload});
  const job=(await calls(copyMethod))[0];
  assert.equal(job.ContentId,session.id);
  assert.equal(job.MaxSizeMb,1);
  assert.equal(job.AudioTrack,1);
  assert.equal(job.TryAnyway,false);
  await progress(job,{status:"review",targetMiB:12});
  await copyPanel.getByText(/about 12 MiB/).waitFor();
  await button("Try 1 MiB anyway").click();
  const retry=(await calls(copyMethod))[1];
  assert.equal(retry.TryAnyway,true);
  assert.notEqual(job.RequestId,retry.RequestId);
  await progress(retry,{status:"compressing",progress:65});
  const stop=button("Cancel compressed copy");
  await stop.getByText("65%").waitFor();
  await stop.click();
  assert.equal((await calls("CancelCompressedCopy"))[0].RequestId,retry.RequestId);
  await progress(retry,{status:"cancelled"});
  await compressedCopy.click();
  await button("3 MiB").click();
  const complete=(await calls(copyMethod))[2];
  await progress(retry,{status:"done",sizeBytes:12000,audioTrack:0});
  await stop.waitFor();
  assert.equal(await button("Copied").count(),0);
  await progress(complete,{status:"done",sizeBytes:2097152,audioTrack:1});
  await button("Copied").waitFor();
  await page.getByText("2.00 MiB · Game").waitFor();
  await compressedCopy.click();
  await copyPanel.getByLabel("Audio in copy").selectOption("-1");
  await button("1 MiB").click();
  const silent=(await calls(copyMethod))[3];
  assert.equal(silent.AudioTrack,-1);
  await progress(silent,{status:"error"});
  await compressedCopy.waitFor();
  assert.equal(await button("Copied").count(),0);
  assert.ok((await calls("GetCompressedCopy")).some(x=>x.ContentId===session.id));
  await progress({RequestId:"away"},{status:"active",limit:1,audioTrack:1,progress:49});
  await stop.getByText("49%").waitFor();
  await stop.click();
  assert.equal((await calls("CancelCompressedCopy")).at(-1).RequestId,"away");
  await progress({RequestId:"away"},{status:"cancelled"});
  await compressedCopy.waitFor();
  await page.setViewportSize({width:1366,height:768});
  console.log("Clipboard limit review, audio choice, cancellation, stale replies and size receipts passed.");
  await page.goto("http://editor.test/");
  await button("Highlights").click();
  const first = { id:"one", status:"processing", progress:10, message:"Extracting", content:session };
  const second = { ...first, id:"two", progress:24, content:{...session,id:"other",title:"Other match"} };
  await receive("AiProgress", first);
  await receive("AiProgress", second);
  await page.locator('[data-highlight-job="two"]').getByText("Other match").waitFor();
  await page.locator("[data-highlight-job] video").first().waitFor();
  assert.equal(await page.locator("[data-highlight-job]").count(), 2);
  assert.equal(await page.locator("[data-highlight-job] video").count(), 1);
  await receive("ActiveHighlights", [second]);
  await page.locator('[data-highlight-job="one"]').waitFor({state:"detached"});
  await receive("AiProgress", {...second, status:"done",progress:100});
  await button("Full Sessions").click();
  const done = {id: 42, status:"done", fileName:"first.mp4",progress:100,currentFileIndex:1,totalFiles:2};
  await receive("ImportProgress",done);
  const next = {...done,status:"importing", fileName:"second.mp4",currentFileIndex:2, progress:64};
  await receive("ImportProgress",next);
  await page.getByText("second.mp4").waitFor();
  await receive("ActiveImports", [{...next, progress:65}]);
  await page.getByText("65%").waitFor();
  // Let the first file's dismissal timer fire while the next file is active.
  await page.waitForTimeout(3150);
  assert.ok(await page.getByText("second.mp4").isVisible());
  await receive("ActiveImports",[]);
  await page.getByText("second.mp4").waitFor({state:"detached"});
  await page.locator('[data-content-id="session"]').click();
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
  await page.locator("video").first().evaluate(v=>v.pause());
  await button("Add Segment").click();
  for (const [width, height] of [[1024,640],[900,560],[800,500],[640,480]]) {
    await page.setViewportSize({width,height});
    await page.locator("video").first().hover();
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    for (const name of ["Back","Play","Enter Fullscreen","Add Segment","Create Clip","Lossless Cut","Add bookmark"]) {
      const reachable = await button(name).evaluate(el=>{
        const {x,y,width,height} = el.getBoundingClientRect();
        return width>0 && height>0 && x>=0 && y>=0 && x+width<=innerWidth+0.5 && y+height<=innerHeight+0.5 &&
          el.contains(document.elementFromPoint(x+width/2,y+height/2));
      });
      assert.ok(reachable, `${name} clipped or covered at ${width} × ${height}`);
    }
  }
  await button("Show segments").click();
  await button("Segment options").waitFor();
  await button("Close").click();
  await button("Show segments").click();
  await page.keyboard.press("Escape");
  await button("Segment options").waitFor({state:"hidden"});
  await button("Add bookmark").waitFor();
  await page.setViewportSize({width:1366,height:768});
  await button("Segment options").waitFor();
  await button("Lossless Cut options").click();
  await button("Create precise clip").click();
  await page.waitForFunction(()=>window.testMessages.some(m=>m.Method==="CreateClip" && m.Parameters.ForcePrecise));
  await button("Lossless Cut options").click();
  await button("Cut & Delete…").click();
  const review = {
    reviewId:"first", name:"Long session", expiresUtc:new Date(Date.now()+600000).toISOString(),
    sourceDuration: 120000, ranges: [
      {fileName:"First",filePath:session.filePath,firstFrame:1,origin:.998,offset:0,length:2.868,start:1.66,end:3.8},
      {fileName:"Second",filePath:session.filePath,firstFrame:97207,origin:97206.989,offset:2.868,length:2.277,start:97207.18,end:97209.23},
    ],
  };
  const decisions = () => page.evaluate(() => window.testMessages.filter(m=>m.Method==="SessionCutDecision").map(m=>m.Parameters));
  assert.equal(await page.evaluate(()=>window.testMessages.findLast(m=>m.Method==="LosslessCut").Parameters.deleteOriginal),true);
  assert.deepEqual(await decisions(),[]);
  await page.setViewportSize({width:640,height:480});
  await receive("SessionCutReview",review);
  await receive("SessionCutReview",review);
  await page.getByText("660 ms before the selection").waitFor();
  await button("Next cut").click();
  await page.getByText(/27:00:07\.180/).waitFor();
  await page.getByText("180 ms before the selection").waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(()=>window.testMessages.some(m=>m.Method==="SessionCutDecision"));
  assert.deepEqual(await decisions(),[{reviewId:"first",deleteOriginal:false}]);
  await page.setViewportSize({width:1366,height:768});
  await receive("SessionCutReview",{...review,reviewId:"next"});
  await button("Delete original").click();
  await page.getByRole("dialog").waitFor({state:"hidden"});
  assert.deepEqual(await decisions(),[{reviewId:"first",deleteOriginal:false},{reviewId:"next",deleteOriginal:true}]);
  console.log("Concurrent highlights, import timers, narrow controls, precise clips and cut reviews passed.");
}
