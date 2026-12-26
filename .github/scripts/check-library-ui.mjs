import assert from "node:assert/strict";

export async function checkLibraryUi(page, session) {
  const receive = (method, content) => page.evaluate(([method, content]) => {
    window.dispatchEvent(new CustomEvent("websocket-message", { detail: { method, content } }));
  }, [method, content]);
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto("http://editor.test/");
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
