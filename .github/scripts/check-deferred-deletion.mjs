import assert from "node:assert/strict";

export async function checkDeferredDeletion(page, session) {
  const receive = (method, content) => page.evaluate(([method, content]) => {
    window.dispatchEvent(new CustomEvent("websocket-message", { detail: { method, content } }));
  }, [method, content]);
  const button = name => page.getByRole("button", { name, exact: true });
  const calls = method => page.evaluate(m => window.testMessages.filter(x => x.Method === m).map(x => x.Parameters), method);
  const card = page.locator('[data-content-id="session"]');
  const offer = {
    id:session.id, name:session.fileName, token:"71e21a21-eb24-4159-8d90-7379e4669cb0",
    tasks:["FFmpeg · compressing video"], mode:"Rembobine", days:7, canRetry:true,
  };
  const notice = page.getByRole("group", {name:"Removal of source", exact:true});
  const waiting = "Move to Trash when ready";
  const respond = status => receive("VideoDeletionResult",{token:offer.token,status});
  const progress = status => receive("CompressionProgress", {filePath:session.filePath,status,progress:50});
  await page.goto("http://editor.test/");
  await card.waitFor();
  await receive("Settings",{confirmBeforeDeleting:false, manualDeleteMode:"Rembobine",trashRetentionDays:7});
  await progress("compressing");
  await card.click({button:"right"});
  await button("Move to Trash").filter({visible:true}).last().click();
  assert.equal((await calls("DeleteContent"))[0].Id,session.id);
  await receive("DeleteContentFailed",{id:session.id,blocked:[offer]});
  await notice.getByText("FFmpeg · compressing video",{exact:true}).waitFor();
  await notice.getByText(/7 days/).waitFor();
  assert.deepEqual(await calls("VideoDeletionRetry"),[]);
  await button(waiting).click();
  await button("Settings").click();
  await button("Cancel removal").waitFor();
  await receive("VideoDeletionWaiting",{token:offer.token,tasks:["FFmpeg · merging videos"]});
  await notice.getByText("FFmpeg · merging videos").waitFor();
  assert.equal(await notice.getByText("FFmpeg · compressing video").count(),0);
  await receive("DeleteMultipleContentResult",{failed:[session.id],deleted:[],blocked:[offer]});
  await button("Cancel removal").click();
  assert.deepEqual(await calls("VideoDeletionRetry"),[
    {Token:offer.token,Cancel:false},{Token:offer.token,Cancel:true},
  ]);
  await respond("cancelled");
  await notice.waitFor({state:"hidden"});

  await button("Full Sessions").click();
  await progress("done");
  await card.click();
  await progress("compressing");
  const header = page.locator("header").filter({has:button("Rename")});
  await header.getByRole("button",{name:"Move to Trash",exact:true}).click();
  await header.getByRole("button",{name:"Confirm",exact:true}).click();
  await receive("DeleteContentFailed",{id:session.id,blocked:[offer]});
  await header.getByRole("button",{name:"Move to Trash",exact:true}).waitFor();
  await button(waiting).click();
  await respond("changed");
  await notice.getByText(/video was kept/).waitFor();
  await button("Dismiss removal notice").click();

  await page.setViewportSize({width:420,height:690});
  const other = { ...offer, mode:"Permanent",name:"recording-".repeat(34), tasks:["FFmpeg · exporting a clip", "Uploading the video"] };
  await receive("DeleteMultipleContentResult",{deleted:["other"],failed:[other.id],blocked:[other]});
  await page.getByText(/FFmpeg · exporting a clip .*Uploading the video/).waitFor();
  const irreversible = button("Delete permanently when ready");
  await irreversible.waitFor();
  const bounds = await irreversible.boundingBox();
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 420);
  await button("Keep video").click();
  await receive("DeleteContentFailed",{id:session.id,blocked:[{...offer,canRetry:false}]});
  await notice.getByText(/Could not verify this file/).waitFor();
  assert.equal(await button(waiting).count(),0);
  await button("Dismiss removal notice").click();
  await receive("DeleteContentFailed",{id:session.id,blocked:[offer]});
  await button(waiting).click();
  await respond("exportFailed");
  await notice.getByText(/Export cancelled or incomplete. The original was kept/).waitFor();
  assert.equal(await button(waiting).count(),0);
  await button("Dismiss removal notice").click();
  await receive("DeleteContentFailed",{id:session.id,blocked:[offer]});
  await button(waiting).click();
  await respond("deleted");
  await notice.waitFor({state:"hidden"});
  await receive("TrashMoved",{folder:"X:/Library",ids:["restorable"],name:session.fileName});
  await button("Undo").waitFor();
  await page.setViewportSize({width:1366,height:768});
  console.log("Busy card and viewer, task labels, opt-in, navigation, cancellation, safe retries, narrow layout and Undo passed.");
}
