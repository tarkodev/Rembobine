import assert from "node:assert/strict";

export async function checkLibraryUi(page, session) {
  const receive = (method, content) => page.evaluate(([method, content]) => {
    window.dispatchEvent(new CustomEvent("websocket-message", { detail: { method, content } }));
  }, [method, content]);
  const button = (name) => page.getByRole("button", { name, exact: true });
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
  console.log("Concurrent highlights, import timers, reconnect and narrow player controls passed.");
}
