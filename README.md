# Rembobine

<img src="icon.svg" width="96" height="96" alt="Rembobine" />

An unofficial fork of [Segra](https://github.com/Segergren/Segra)
focused on gameplay screenshots and more control over recording and playback.

## Roadmap

- [ ] Add **Albums** so users can group videos and screenshots into named collections.
- [ ] Add **Favorites** so users can mark videos and screenshots as favorites and browse them together.
- [ ] Import local Medal clips with their game, title, and recording date when available.
- [ ] Import an existing Segra library in place, including sessions, replays, clips, highlights, and bookmarks.
  Show which items are already present before importing.
- [ ] Give each gameplay event a shared bookmark across its session, replays, clips, and highlights.
  Keep a timestamp for each video. Editing or deleting the shared bookmark should update the corresponding MP4 chapters.
- [ ] Preserve screenshot titles and Full Session links when a screenshot is renamed or moved in File Explorer.
- [ ] Refresh thumbnails when a video or screenshot is edited in place by another app. Update the displayed
  duration when a video is trimmed.

### Library and screenshots

- [x] Choose **Rembobine Trash**, **Windows Recycle Bin** or **Delete permanently** in
  **Settings → Storage → Manual deletion**. This applies to gallery and player actions, selections,
  and the reviewed original of a lossless cut. Existing profiles keep their current behavior.
- [x] Open **Trash** to restore a recording together with its own webcam, title, bookmarks and screenshot
  links. The original path must be available. Trash belongs to each recording folder, uses disk space
  and is excluded from the library quota. Set a retention period of 1–3650 days for new items or turn
  expiration off. Existing deadlines stay visible and are checked while that library is open.
- [x] On supported Windows volumes, keep a local hard link until the shell confirms the move to the
  Recycle Bin. Restore the files through Explorer. For full app metadata, choose Rembobine Trash.
  Automatic storage cleanup, replacing an original after compression and discarding live recordings
  still remove files permanently.

- [x] Show the Rembobine name and yellow rewind icon in the app and Windows taskbar, with a red dot while recording.
- [x] Add **Open folder** to all five galleries. With a game filter selected, open that game's folder when it exists.
- [x] Refresh the library when files are added or deleted in File Explorer, including batches of changes.
  A copied MP4 appears when the copy finishes.
- [x] Keep a video's title and bookmarks when it is renamed or moved within the library. Moving it from Clips
  to Highlights moves its card to that gallery. Copying it creates a second card.
- [x] Show the game icon, file size, and local creation time on video cards. Organize screenshots by game,
  use replay-style filenames for captures, and migrate existing captures to the new layout.
- [x] Reuse the open File Explorer window for **Open Folder** and **Open File Location** on Windows.
  Opening a file location selects the requested file in its folder.
- [x] Add `Rembobine.exe --quit` on Windows for local updates. It requests the same shutdown as **Quit Rembobine**
  in the system tray and waits for the app to exit. It also succeeds if Rembobine is already closed.
- [x] Add **📷 Screenshots** below **Highlights** and a configurable **Take Screenshot** hotkey. It saves a PNG
  from the active game recording or replay buffer.
- [x] Add **Save Frame as Screenshot** to the paused video player. Both capture methods save to the same gallery
  and play a shutter sound at the configured **Sound Effects Volume**.
- [x] Add image import, game filters, sorting, and a dedicated screenshot viewer with navigation, zoom, and fullscreen.
- [x] Browse a Full Session's screenshot bookmarks in chronological order. **Back** restores the original
  video position and playback state after browsing.
- [x] Select screenshots in the gallery with **Ctrl + click** or a drag rectangle, then delete the selection together.
- [x] Show **Copy**, **Rename**, **Open File Location**, **Delete**, and **Tools** in the screenshot header.
  **Tools → Open Full Session** opens the recording at the captured frame when a session is linked.
- [x] Rename the screenshot file inline and keep the image and zoom level in view after renaming.
- [x] Highlight the current library section in the sidebar while viewing a video or screenshot.
- [x] Add **Show Import in Clips and Highlights** under **Settings → Preferences → Interface**. It is off by default.
  When enabled, the **Import** button on each page adds MP4 files to that library.
- [x] Rename the replay library to **Replay Buffers** in the sidebar, page heading, and menu customization.
- [x] Copy screenshots on Windows as both an image and a file. New captures are copied by default.
  Press Ctrl+C to copy a saved screenshot from its viewer or the gallery.
- [x] Link frames saved from the player to screenshot bookmarks on the source timeline.
  Hover over a screenshot to see its source video filename.

### Playback, bookmarks, and clips

- [x] Pan the timeline by dragging the zoom bar and adjust the visible interval with either handle.
  Zoom around the playhead when it is visible. Show a frame timecode alongside the bookmark rows.
- [x] Display the audio waveform preparation percentage while the waveform is being generated.
- [x] Show overlapping bookmarks individually. Hover to preview the saved replay, clip, or kill/goal highlight range.
  Click to select a range and jump to its start. Seeking keeps it selected, and hovering another range previews it temporarily.
- [x] Jump to the exact timestamp of a manual or screenshot bookmark. Preserve playback or pause when seeking
  or navigating between media. Click the video or press Space or K to toggle playback. Hold Space for 2× playback.
- [x] Click a segment boundary or bookmark triangle on the timeline ruler to seek to its exact position.
  New segments are sized to the visible timeline. Playback can pause on the last frame of a segment.
- [x] Include the displayed start and end frames in clip exports. Edit the clip card or cancel the export
  from the library while it runs.
- [x] Use **Lossless Cut** to export selected segments as new Full Sessions and keep the original recording.
  Follow progress in the library. **Cut & Delete** requires a separate confirmation to delete the original.
- [x] Carry gameplay bookmarks into exported clips and highlights at their positions in the finished video.
- [x] Add **Use Recording Time for Clips and Screenshots** (off by default). When the recording time is known,
  use the end of the clip selection or the selected screenshot frame for library dates, filenames, and file dates.
- [x] Add **Replay Saved** and **Screenshot Saved** bookmarks to the current **Full Session** after each successful
  save. The bookmark menu opens the media, and **Back** returns to the same playback position in the session.
- [x] Add **Tools** to the right of **Delete** in the video player to compress a clip or highlight,
  or create a highlight from an eligible Full Session. **Open File Location** is a separate toolbar button.
- [x] Open a linked Full Session from **Tools** in the replay player or screenshot viewer,
  including while the session is still recording. A screenshot opens the session at its exact frame.
  **Back** returns to the replay or screenshot.
- [x] Add a **Clip Saved** bookmark at the end of each exported segment. **Open Clip** plays that
  excerpt from its start in the finished clip. In the clip player, **Open Full Session** opens the source session
  for the current excerpt when a link is available.
- [x] Remove the linked bookmarks from the source **Full Sessions** when a replay, clip, or screenshot is deleted.
- [x] Confirm or cancel deletion directly in the player for saved videos and in the screenshot viewer.
- [x] Handle Escape one level at a time in the player.
- [x] Toggle playback once on a single or double click. Use the fullscreen button to enter fullscreen.

### Recording, storage, and online settings

- [x] Set **Video size** and **Framing** in **Settings → Recording → Video Settings**. Each game in
  **Settings → Games** can inherit or override either choice independently. Changes apply at the next recording.
  **Dynamic** starts when the game window is ready and adapts to resizing inside a fixed 16:9 video.
  **Native** waits for the initial window size and limits the output height to the selected resolution.
  **Fit** keeps the entire image with bars if needed, **Fill** crops the edges, and **Stretch** changes the proportions.
  New and upgraded profiles start with **Dynamic + Fit**. For stretched 4:3 recordings, select **Dynamic + Stretch** for that game.
- [x] Offer **Display Game** above **Display Capture** when an eligible game is running and the recorder is idle.
  After a manual stop, automatic recording stays paused until the game exits. **Display Game** can restart it sooner.
- [x] Create recording folders when media is first written.
- [x] Control online game artwork separately from account sign-in, uploads, and sharing.
- [x] Add **Recording Start Sound** under **Settings → Preferences → App**, below **Sound Effects Volume**.
  **Off** mutes the start beep. **Manual Only** (default) plays it when you start a recording yourself.
  **Manual & Automatic** also plays it when Rembobine starts a recording automatically. Saving a replay
  plays its own confirmation at the configured **Sound Effects Volume**.
- [x] Add **Recording Stop Sound** next to **Recording Start Sound** with **Off**, **Manual Only** (default),
  and **Manual & Automatic**.
- [x] Add **Enable Recording Preview** and **Disable Recording Preview** to the **⋯** menu on the active
  recording card. The menu shows the action for the current preview state.
- [x] Add **Exclude Replay Buffer From Storage Limit** under **Settings → Storage**, above
  **Exclude Clips and Highlights From Storage Limit**. It is on by default. While on, saved replays
  are excluded from the storage quota and the cleanup it triggers. With a quota set, **Storage Usage** shows their size
  as **not counted**.

  > Replay Buffers are kept when freeing up space. When on, their size is excluded from the limit.

## Installing Rembobine

On a new profile, press **F7** to take a screenshot, **F8** to save a replay, or **F10** to add a bookmark.
You can change these under **Settings → Hotkeys**. Existing profiles keep their saved hotkeys.

Build Rembobine from source using the [setup instructions](CONTRIBUTING.md). Packaged releases use
`Rembobine-win-Setup.exe` on Windows and `Rembobine.flatpak` on Linux. On Windows, select
**Rembobine** in Installed apps to uninstall it. On Linux, use `flatpak uninstall io.github.tarkodev.Rembobine`.

Rembobine keeps its own settings and library. On Windows the settings are in `%AppData%\Rembobine`.
On first launch, Rembobine opens `Videos/Rembobine` and indexes the recordings already there.
It creates that folder if needed. When a previous Windows build of Rembobine used the same library,
the app can restore its settings, titles and bookmarks into its own profile. Automatic deletion by
size or age is disabled when adopting existing recordings. You can set a limit again in Settings.
You can keep Segra installed with its existing settings, recordings and bookmarks.

## Updating the fork from Segra

Run `npm run upstream` in the repository to check the latest Segra tag, including betas.
The alias `npm run segra` accepts the same options. Use `npm run upstream -- -Channel Stable`
for final releases only. The command checks
the merge without changing your checkout. It keeps Segra's tags separate from release tags
used to publish Rembobine. Packaged releases still update from Rembobine.
Local builds show the fork revision, Segra base and live OBS version in
**Settings → Advanced**. They never install a release over local changes.

1. With a clean checkout, run `npm run upstream -- -Prepare`. To pin a version, add
   `-Tag v2.1.0-beta.2` or the tag printed by the check. This creates a separate
   Git worktree in `artifacts/segra-<tag>` and starts a merge on `integrate/segra-<tag>`.
2. In that worktree, review the upstream changes and stage any conflict resolutions.
   Check the fork's identity, settings, library and capture behavior. Run `npm run verify`
   on Windows. The tests use synthetic files and a headless browser. They leave the
   installed app alone. Inspect `git diff --cached`, then use `git commit --no-edit`.
3. Return to the original checkout and run `git merge --ff-only integrate/segra-<tag>`
   with the printed branch name. Use `git lfs push origin main` before `git push origin main`
   if new OBS bundles were added. Remove the clean worktree with
   `git worktree remove artifacts/segra-<tag>` once you are done.
4. To update an existing Windows installation, run `npm run install:local` from the
   clean, committed checkout. It runs verification if needed, compares the build
   and OBS hashes, backs up changed binaries and the profile under
   `%LOCALAPPDATA%\Rembobine\LocalUpdates`, and restarts a running recorder minimized.
   To preview the files first, run `npm run verify` followed by
   `npm run install:local -- -Plan`. Keep the backups private. They include settings
   and catalog data. A failed replacement rolls back the program files and leaves
   the profile and recordings in place. The command never updates standalone Segra
   or installs a privileged hotkey broker.

Use Git 2.43+, Git LFS and PowerShell 7.6. Verification also needs the .NET 10 SDK
(10.0.405 or newer recommended),
Node.js 24 with npm, FFmpeg on PATH, and Edge or another Chromium executable
(`BROWSER_PATH`). To leave other projects on an older SDK, you can extract the official
Windows x64 .NET SDK 10.0.405 into `artifacts/dotnet-10.0.405` in your main checkout.
Only test upstream changes you have reviewed. To cancel a pending
merge, use `git merge --abort` inside the integration worktree.

## Upstream Segra

The overview and code signing information below describe the original Segra project.

<img height="100" src="https://cdn.segra.tv/icon.png"/>

**Segra** is an open-source game recorder built on Open Broadcaster Software (OBS). It records your games in the background, lets you clip the good parts with a hotkey, and uploads them to [Segra.tv](https://segra.tv).

### Clip Editor

![image](https://github.com/user-attachments/assets/beed0524-35f1-48be-9dd8-c2455959d2f9)

### Highlights

![image](https://github.com/user-attachments/assets/481cc9fa-3efb-412d-b668-8be7d11b9851)


### Settings

![image](https://github.com/user-attachments/assets/de300431-1b63-4ed2-a022-110f8f828d1a)


---

## Features  
- Auto-starts recording when a game launches
- Replay buffer, save the last moments with a hotkey
- Up to 4K 144 FPS, HDR on Windows
- H.264, HEVC and AV1 (NVENC, AMD AMF, Intel QSV or x264)
- Multiple audio devices, separate audio tracks, mic noise suppression
- Clip editor with timeline and audio waveform
- Auto highlights from kill/death tracking in CS2, League, Dota 2, PUBG, Rocket League, Rust, Minecraft, RuneScape: Dragonwilds, War Thunder and GTA
- Upload to **[Segra.tv](https://segra.tv)**
- Per-game overrides for quality, recording mode, HDR and volume
- Storage limit auto-deletes old recordings

---

## Why "Segra"?  
**Segra** (pronounced *"say-grah"*) means **"to win"** in Swedish. We built Segra to help you preserve those moments: the chaotic fun with friends, the clutch plays, and the wins (*segra!*) that deserve their own highlight reel.  

---

## Contributing  
See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, dependencies, and dev workflow.
Help improve Segra by:  
- Report bugs or suggest features  
- Submit pull requests

---

## License  
Segra is **GPLv2 licensed**.  

---

## Code Signing Policy
<table>
  <tr>
    <td><a href="https://signpath.org/" target="_blank"><img src="https://avatars.githubusercontent.com/u/34448643" height="30" alt="SignPath logo" /></a></td>
    <td>free code signing on Windows provided by <a href="https://signpath.io/" target="_blank">SignPath.io</a>, certificate by <a href="https://signpath.org/" target="_blank">SignPath Foundation</a></td>
  </tr>
</table>


**Team roles**

| Role      | Person |
|-----------|--------|
| Authors   | @Segergren |
| Reviewers | @Segergren |
| Approvers | @Segergren |

See our [Privacy Policy](https://segra.tv/privacy).

## Star History

<a href="https://www.star-history.com/?type=date&repos=Segergren%2FSegra">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=Segergren/Segra&type=date&theme=dark&legend=top-left&sealed_token=JAaIsTwnipw7yKMwYTxXAZTVKOfmPUNhuDq2_b7iPCO4-K-c1tnLij-MXN0o8ZbyGH-ydukOtzcwUcsqXaiT89vKt6uwbFN8sKxKTRX9DGRLb1PPfRBgE7Wk8RrqLcQINaezbgie3IQEx-RMzNP98N3s2eQLQJgAXde2kUEHsgzPYk_DNdNIy58gfLsE" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=Segergren/Segra&type=date&legend=top-left&sealed_token=JAaIsTwnipw7yKMwYTxXAZTVKOfmPUNhuDq2_b7iPCO4-K-c1tnLij-MXN0o8ZbyGH-ydukOtzcwUcsqXaiT89vKt6uwbFN8sKxKTRX9DGRLb1PPfRBgE7Wk8RrqLcQINaezbgie3IQEx-RMzNP98N3s2eQLQJgAXde2kUEHsgzPYk_DNdNIy58gfLsE" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=Segergren/Segra&type=date&legend=top-left&sealed_token=JAaIsTwnipw7yKMwYTxXAZTVKOfmPUNhuDq2_b7iPCO4-K-c1tnLij-MXN0o8ZbyGH-ydukOtzcwUcsqXaiT89vKt6uwbFN8sKxKTRX9DGRLb1PPfRBgE7Wk8RrqLcQINaezbgie3IQEx-RMzNP98N3s2eQLQJgAXde2kUEHsgzPYk_DNdNIy58gfLsE" />
 </picture>
</a>


## Acknowledgments
- **[OBS Studio](https://obsproject.com)**: Segra records through OBS (libobs).
- **[ObsKit.NET](https://github.com/Segergren/ObsKit.NET)**: C# bindings for libobs, written for Segra.
- **[FFmpeg](https://github.com/FFmpeg/FFmpeg)**: for video and image encoding.  
