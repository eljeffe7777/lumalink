# LumaLink

LumaLink is a small web app that controls your **Govee lights** from any browser on your home network. It runs on a Windows PC and has no dependencies beyond Node.js.

- **Lights**: control lights and groups: power, brightness, color, white temperature, scenes, segments.
- **Music**: draw a light show on a timeline (Sequencer) or let a group of lights react to the song (Beat Match).
- **Schedule** scenes, colors and saved music shows. Schedules run on the PC even when no browser is open.
- **Status**: a live page showing what the server and every light is doing.
- Works over the **Govee cloud** and, where supported, the **local network (LAN)** for fast, limit-free control.

> **Quick start:** see `LumaLink-Quick-Start-Guide.pdf` (or `.docx`) for a two-page walkthrough. This README is the full reference.

> **v1.0-beta.** This is a beta release. Everything described here works, but expect rough edges. Please report problems on the [Issues](https://github.com/eljeffe7777/lumalink/issues) page.

## Download

1. Open the [**Releases**](https://github.com/eljeffe7777/lumalink/releases) page and pick the newest release (currently **v1.0-beta**).
2. Under **Assets**, download **`LumaLink-v1.0-beta.zip`**.
3. Right-click the zip and choose **Extract All…**. Extract it to a folder of its own, for example `C:\LumaLink`.
4. Follow **Setup** below.

You can also press **Code > Download ZIP** on the main page, which gives you the same files.

## Updating from an earlier version

Your settings, groups, shows and schedules live in `data.json`, which is created on your PC and is never part of a download, so updating keeps them.

1. Close the LumaLink server window (or press Ctrl+C in it).
2. Copy your current LumaLink folder somewhere safe, just in case.
3. Extract the new zip **over** your LumaLink folder and let it replace the files. Don't delete `data.json`, `states.json`, `product-links.json` or the `songs` and `backups` folders.
4. Start it again with **start-lumalink.bat**, then press **Ctrl+F5** in your browser so it loads the new page.

If you set up autostart before, it keeps working; there is no need to run `install-autostart.bat` again.

## Files

| File | What it does |
|---|---|
| `index.html` | The whole web app (one file). |
| `server.js` | The server. Plain Node.js, nothing to install. |
| `start-lumalink.bat` | Starts the server and restarts it if it ever stops. |
| `install-autostart.bat` / `remove-autostart.bat` | Start LumaLink when you sign in to Windows, or undo that. |
| `LumaLink-Quick-Start-Guide.pdf` / `.docx` | The two-page quick start guide. |

These are created on your PC as you use LumaLink. They are personal (your API key is in `data.json`), so they are never uploaded here:

| File | What it does |
|---|---|
| `data.json` | Your key, groups, shows, schedules and sequences. |
| `backups/`, `data.json.bak` | Automatic copies of `data.json`. |
| `states.json` | What each light was last doing, so the tiles survive a restart. |
| `product-links.json` | Remembered links from model numbers to Govee's website. |
| `songs/` | Songs used by saved shows. |
| `lumalink.log` | The server's log (about 1 MB, then one older copy is kept). |
| `revert-*.bat`, `index.backup-before-*.html` | One-click undo for updates made on your PC (see *Reverting an update*). |

## Setup

1. Install **Node.js** (LTS) from nodejs.org.
2. Keep all the LumaLink files in one folder, for example `C:\LumaLink`.
3. Double-click **start-lumalink.bat**. If Windows Firewall asks, allow Node.js on **private** networks.
4. Your browser opens the app (default address `http://localhost:3000`). From a phone or tablet on the same Wi-Fi, use the address shown in the server window.
5. Get an API key in the Govee Home app: **Profile > Settings > Apply for API Key**.
6. Open **Settings** (the gear at the top right), paste the key and press **Connect**. You only do this once.

To start with Windows, double-click **install-autostart.bat** (right-click and *Run as administrator* if it says it did not work).

## The screen

- **Top bar:** the tabs (**Lights**, **Music**, **Schedule**, **Status**), the connection chip and **Settings** (your API key and **LAN Light Settings**). On a phone the tabs move to a bar at the bottom of the screen, and the connection chip becomes a colored dot.
- **Starting up:** for the first minutes after the server starts, a thin strip under the top bar shows the network search and scene loading.
- **Lights page:** one summary line (how many lights, how many are on, offline and on the LAN) with an **All** on/off switch, **group chips** that filter the list, one **tile per light**, and a single **light card** with brightness and the tabs Color, White, Scenes and More. On a phone or narrow window the light card opens as a pop-up sheet when you tap a tile.
- **Main area:** the controls for whatever is selected.

## Lights tab

Every light tile is a **live view** of that light. Under its name you see whether it is **on or off**, what it is doing (a **color**, a **white temperature**, a **scene** or DIY scene by name, or music mode), its **brightness**, and any **show or schedule using it**. The color square on the card follows the light, with a rainbow square for scenes and music mode. Group cards show how many of their lights are on.

The cards update by themselves every few seconds. They follow everything LumaLink sends (including schedules and shows), and LumaLink reads each light from Govee when you open the Lights page and every 5 minutes after that, so no button is needed. That check uses one Govee call per light, so it pauses after 15 minutes with no click, tap or key press and starts again as soon as someone uses the page. A page left open overnight makes no Govee calls. What the lights were doing is remembered in `states.json` so it survives a restart.

Select a light to see only the controls it supports.

- **Power, Brightness, Color, White temperature** with buttons, sliders and swatches.
- **Scenes:** open the **Scenes** tab and the light's scenes load by themselves; search and tap one. Switch to **My DIY** for scenes made in the Govee app. **Reload scenes for all lights** is under **More**.
- **Segments** (light strips): choose a color, then tap a segment.
- **Built-in music mode:** the light listens through its own microphone.
- **Per-LED control test (More tab, experimental):** some lights can show a different color on each segment or LED when controlled over the local network. Press **Test per-LED support** on a light that shows the LAN badge. For about 14 seconds it shows three blocks (red, green, blue), then a smooth red-green-blue blend, then asks what you saw and remembers your answer for that light. The light is put back to what it was doing. **Stop the test** ends it early. Turn the light on at a fairly high brightness first, and close the Govee Desktop app and Razer Synapse while testing, because only one program can control a light this way at a time. This only checks which lights support it; nothing else in LumaLink uses it yet.
- **Groups:** press the **＋** chip, name it and tick the lights. Pick a group chip, then tap **Whole group** to control all its lights together (**Edit group** and **Delete group** are under **More**). A group's scene list only shows scenes that **every** light in it has, so load scenes on the group first.

## Music tab

With no song open, the tab shows **Choose a song** and your **saved shows** (each with Play, Schedule, Edit, Rename and delete). Editing a show works best on the PC.

- **Top row** (once a song is open): **Close show** and the **Sequencer / Beat Match** switch.
- **File bar** (in both the Sequencer and Beat Match windows): the menus, the open show's name, a status (**Not saved yet**, **Unsaved changes** or **All changes saved**) and a **Save** button.

### File and menu bar

| Menu | What is in it |
|---|---|
| **File** | New show from a song, Open show (Ctrl+O, drops down your saved shows with Play now, Schedule, Edit, Rename, delete), Recent, Save (Ctrl+S), Save as new show (Ctrl+Shift+S), Rename (F2), Schedule this show, Play on the PC now, Delete show, **Close show** |
| **Edit** (Sequencer) | Undo, Redo, Copy, Paste, Duplicate, Select all blocks, Delete selected block, Add a row, Add a row for every light, Remove this row |
| **Add** (Sequencer) | The block types to draw: Color, Fade, Brightness, Pulse (LAN), Scene, Power, Sound effects, Beat Match |
| **Play** (Sequencer) | Play/Pause, back to the start, back/forward 10 seconds, Turn off the lights |
| **View** (Sequencer) | Zoom, Snap, Dark gaps, Show virtual lights, Send early by |
| **Lights** (Sequencer) | Refresh LAN lights, Turn off the lights |

**Close show** removes the song from both the Sequencer and Beat Match and clears everything, like a freshly opened page. It asks first if there are unsaved changes. Opening the same song again starts blank.

### Sequencer

A grid like a light-show sequencer. Each **row** is a light, a group or all lights; the columns are the song's timeline. Each effect is a colored **block** on its row.

1. Open a song with **File > New show from a song...**.
2. Add rows with **Edit > Add a row...** or **Add a row for every light**.
3. Pick what to draw with the **Add block** buttons (or the **Add** menu), then **drag on a row** to draw. Double-click an empty space for a quick block. Drag a block to move it, drag its ends to resize, Shift-click to select several. Blocks in a row cannot overlap.
4. **Click a block** to edit its effect, times, colors and settings. You can change the effect of a drawn block with the buttons or its dropdown.
5. Play with the buttons beside the timeline (back to start, back 10 s, play, pause, forward 10 s) or click the waveform to jump.
6. **File > Save** (Ctrl+S). The first save asks for a name and uploads the song and sequence so the PC can play it, even with no browser open.

Block types: **Color**, **Fade**, **Brightness** (optionally with a color glide), **Pulse (LAN)**, **Scene**, **Power**, **Sound: brightness**, **Sound: color organ** and **Beat Match**. Fast effects (fades, ramps, pulses, sound effects) need local network control. The line under the toolbar says whether your lights are on the LAN; **Lights > Refresh LAN lights** searches again.

Other handy things: **Snap**, **Zoom**, **Dark gaps** (lights turn off between effects, on by default), **Send early by** (makes up for the lights' small delay), and **Show virtual lights**, a row of on-screen bulbs that shows what each light would be doing at the playhead so you can try a show without watching the room.

Keys: Ctrl+S save, Ctrl+Z / Ctrl+Y undo and redo, Ctrl+C / Ctrl+V copy and paste, Ctrl+D duplicate, Ctrl+A select all, Delete, arrow keys (nudge), Space (play/pause), Escape (deselect).

### Beat Match

Makes a **group of lights flash to the song** by following its **bass**, **mids**, **treble** or overall **loudness**. It is for lights on the local network (LAN).

There are two ways to use it:

- **On its own:** turn Beat Match on and save. The show is just Beat Match, with no effects on the Sequencer.
- **With the Sequencer:** also draw effects on the Sequencer and they play with the same song. Use different lights in each, or press **Move to Sequencer grid** to place Beat Match on the timeline for just part of the song.

The Beat Match window has three parts. **Lights:** add lights (or **Add every light**, which spreads the sounds out), and choose for each what it **follows**, what it **changes**, its **reaction** (punchy, smooth, or on the beat), a **shift** in milliseconds and two **colors**. **Feel:** a **Style** (Club, Rock or Chill), **Sensitivity**, **Lowest brightness** and **Flash on the beat**. **Advanced** (closed until you open it): the tempo with **Half speed** / **Double speed**, a click on every beat to check it by ear, **Updates** per second and **Move to Sequencer grid**. Then **File > Save**.

### Saved shows

A show is a song plus its sequence and Beat Match setup, saved on the PC. They are listed on the Music tab when no song is open, and under **File > Open show...**. Each has **Play now**, **Schedule**, **Edit** (loads it back for changes; save to update it), **Rename** and delete. Each song also keeps its own work in progress on the PC, so any browser on your network sees it.

## Schedule tab

Schedules run on the PC even when the browser is closed.

**Scenes and colors.** The tab lists your schedules as cards. **+ New schedule** or **Edit** opens the builder (beside the list on a PC, as its own page on a phone; **‹** goes back), in four steps.

1. **Name and lights:** tick one or more lights (or groups). Lights in a ticked group are highlighted so you can see which will be used.
2. **When:** at a set time (with an optional end time and repeat), or repeat every few minutes inside a time window.
   Right below the times, **When the schedule is done** lets you choose: **Power the lights off** (switches them off at the end time, or just after the last step if there is no end time) or **Keep the lights on, running the last step** (they stay on whatever the last step set). New schedules default to **Power the lights off**. Schedules saved before this option existed keep their old behavior (an end time means lights off, no end time means they stay on) until you edit them.
3. **Days and dates:** pick the days of the week and optional *Active from / Until* dates (the same date in both makes it one-time).
4. **Steps:** add **Color**, **Scene**, **Brightness** or **Power** steps and reorder them.

Press **Save schedule** to save and go back to the list. Editing a schedule while it is running does not interrupt it: each light stays on its current step, and the next step comes from the edited list. If you click another schedule while you have unsaved changes, LumaLink asks whether to save or discard. The schedule you are editing is highlighted and named at the top of the builder. Each card has an **On/Off** switch and **Run now**, **Stop** (stops it and powers its lights off), **Edit** and the trash icon to delete; on a phone these are behind the **⋯** button. **Run all now** starts every enabled schedule. You can **Export** and **Import** schedules.

**Music shows.** Pick a saved show, set the **Start time** and days, optionally **Stop at** and **Repeat the show until then**, and save.

## Local network (LAN) control

Sends commands straight to your lights over Wi-Fi, with no internet limits.

1. In the Govee Home app, turn on **LAN Control** for each light (not every model has it).
2. In LumaLink open **Settings > LAN Light Settings** and tick **Use the local network**.
3. Press **Find lights on my network** and wait about 15 seconds. Press it again if a light is missing. The server also searches 45 seconds and 2 minutes after it starts.
4. Press **Save**.

Scenes and some advanced features still use the internet.

## Status

A live page (refreshes every few seconds): server uptime, Govee key and API calls (press **API today** for the per-light breakdown), LAN scan results, everything running now and which lights it is using, each light's connection and last command, each schedule's next start, and the recent log.

## Keeping it running

- **Restarts itself:** `start-lumalink.bat` starts the server again 5 seconds after an unexpected stop. Closing the window or pressing Ctrl+C stops it for good.
- **Safe settings:** `data.json` is written to a temporary file and swapped in, the previous version is kept as `data.json.bak`, and `backups/` keeps one copy a day for 7 days. A damaged file is set aside and the newest backup is used.
- **Health check:** open `http://localhost:3000/api/health`.
- **Keep the PC awake** for schedules (Windows Settings > Power: never sleep when plugged in).
- **OneDrive:** it works from a OneDrive folder, but OneDrive can briefly lock files while syncing. A folder such as `C:\LumaLink` avoids that.

## Good to know

- Govee allows about **10 commands per minute per light** and **10,000 per day**. Click the API-calls box to see usage.
- Scenes must be **loaded** before you can pick them.
- There is **no login**. Keep LumaLink on your home network and never expose it to the internet.

## Troubleshooting

| Problem | Try this |
|---|---|
| Page will not load | Make sure the server window is still open. |
| No lights listed | Check the API key and press **Connect** again. |
| Local scan finds nothing | Turn on LAN Control in the Govee Home app, use the same Wi-Fi, allow Node.js in the firewall. |
| No scenes to pick | Press **Load scenes** (or **Load all scenes**) first. |
| Show plays no sound | Check the PC volume and that the song is an mp3, wav, wma or m4a file. |
| A light ignores commands | You may have hit the per-minute limit. Wait a minute. |
| A fast effect does nothing on one light | That light is not on the LAN. Use **Lights > Refresh LAN lights** in the Sequencer, or **Find lights on my network** on the Status tab. |

## Reverting an update

Every update keeps a copy of the previous `index.html` as `index.backup-before-<name>.html` and a matching `revert-<name>.bat`. The `.bat` files and backups are in the `backups` folder. To undo the December 2026 layout update (bottom tabs on phones, Lights/Music/Status names), run `backups\revert-ui-refresh.bat`. Double-click the `.bat`, then press Ctrl+F5 in your browser. Reverting also removes that update's fixes.


**Restarts mid-evening:** if LumaLink is restarted while a repeating schedule is inside its time window, the schedule picks its cycle back up right away, so the lights keep changing scenes and the scene name shows on each card.

**Loading and connection icons:** the Lights page shows a loading animation while it reads your lights, and a pulsing `Checking…` on lights it has not read yet. A tile shows a network icon when the light is also reachable on your local network (LAN); the summary line says **cloud only** when none are.

**Ignored devices:** Govee sync boxes (model H1167) and DreamView entries are never imported. They are left out of the light list and the LAN scan, are never contacted, and any saved trace of them (groups, schedules, scene lists, stored status) is removed each time LumaLink starts. **Refresh** on the Status page shows what it is doing and only asks the LumaLink server, so it uses no Govee calls.

**Finding lights on the local network (LAN):** each scan now also asks every address on your network directly, not only by multicast (which routers and mesh Wi-Fi often drop). A light that misses a single scan is kept for 10 minutes. The log and the Status page list the lights that were not found. Those lights still work over the internet. A light can only be found if its model supports LAN control and **LAN Control** is switched on for it in the Govee Home app.

**Start-up progress box:** the "LumaLink is starting up" box appears only when you open or refresh the page, or press a LAN scan button. Background scans and scene loads that the server runs by itself stay quiet.

**On a phone:** every tab fits a phone screen without sideways scrolling. The Lights page opens a light as a pop-up sheet, the sequencer menu bar and Sequencer / Beat Match switch fit the width, and the lights and schedules on the Status page become cards.

## Look and feel

LumaLink uses a dark navy theme with a muted steel-blue accent that matches the logo. Active tabs, selected chips and primary buttons are blue, "on" and "connected" states are soft aqua, and anything that needs attention (a light that can't be reached, a block that is out of range) is amber. To go back to the earlier pink theme, run `revert-blue-theme.bat`.

## Model number links

On the Control page, the model number under a light's name (for example H70D2) is a link to that light's page on Govee's website. The server finds each page by itself: when it loads your lights, and again every 10 minutes for any new ones, it searches Govee's store for the model number, checks that the page really mentions it, and remembers the answer in `product-links.json` (next to `server.js`). If no page can be found, or Govee's website can't be reached yet, the link searches Govee's website for the model number instead, and the server tries again later. You can delete `product-links.json` at any time to make it look everything up again.
