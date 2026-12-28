# Story Box Studio — setup

The Studio has two parts:

| Part | Where it lives | What it does |
|---|---|---|
| Back end (`apps-script/`) | Your Google account (Apps Script + a "Story Box" Drive folder) | Stores stories and figures, and lets the box download them |
| Studio page (`docs/index.html`, with `docs/audio.js`) | Any free https web host (GitHub Pages) | Records chapters, makes MP3s and covers, and scans figures on Android |

## Part 1: back end (about 10 minutes)

1. Go to <https://script.google.com> and click **New project**. Name it **Story Box**.
2. Click **Project Settings** (the gear icon) and tick **Show "appsscript.json" manifest file in editor**.
3. Back in the **Editor**, open `appsscript.json` and replace everything in it with this folder's `apps-script/appsscript.json`.
4. Open `Code.gs` and replace everything with this folder's `apps-script/Code.gs`. Click **Save**.
5. In the function menu at the top, choose **setup** and click **Run**. Google asks for permission:
   choose your account, then **Advanced → Go to Story Box (unsafe)** → **Allow**.
   ("Unsafe" only means Google hasn't reviewed a script you wrote yourself.)
6. The **Execution log** shows three lines: the Drive folder address, **STUDIO_KEY** and **BOX_KEY**. Keep this tab open.
7. Click **Deploy → New deployment**. Under "Select type" (the gear icon) choose **Web app**:
   - Execute as: **Me**
   - Who has access: **Anyone**

   Click **Deploy** and copy the **Web app URL** (it ends in `/exec`).

Why "Anyone": the box can't sign in to Google. Every request still needs one of the secret keys,
and the box's key can only *download* story files and hand in messages from the kids.

**Later code changes:** use **Deploy → Manage deployments → ✏️ Edit → Version: New version → Deploy**,
so the web app URL stays the same.

## Part 2: Studio page

The page is published by GitHub Pages from the `docs/` folder at https://littleratt.github.io/story-box-studio/
Then make your **setup link** by joining the page address with the URL and key:

```
https://littleratt.github.io/story-box-studio/#api=<Web app URL>&key=<STUDIO_KEY>
```

Open the setup link once on each phone or computer you use. It remembers the connection after that.
Keep the link private: anyone who has it can change your stories.

## Part 3: family recordings

`docs/record.html` is a separate page where family record a story on their own phone. In the Studio, tap
**Send a recording link**. The first time, this creates the FAMILY_KEY; there is nothing to set up in Apps Script
beyond having the current `Code.gs` deployed. Recordings show up in the Studio under **From family**.

## Part 4: messages from the kids

With box software 2.15 and the current `Code.gs`, the kids can record a message on the box (tap the red button under the owl).
It arrives in the Studio under **From the kids** and in the Drive folder Story Box/messages, usually a minute or two after they
leave the box alone. An older `Code.gs` can't take messages; the box then keeps them on its SD card until it can.
**Box settings** in the Studio can turn this off.

## Moving the box to a new address or key

Box software 2.13 and newer can learn a new web app address or box key over Wi-Fi, so the SD card can stay in the box.
You only need this if the address has to change (for example a new Google account) or BOX_KEY has leaked.

1. In the **old** Apps Script project, open **Project Settings → Script properties → Edit script properties**.
2. Add **MOVE_KEY**: the new box key. For a new project, that's the BOX_KEY of the new project.
   For a leaked key, make up a new one of 32 letters and numbers.
3. Only if the address changes, add **MOVE_SERVER**: the new web app URL (ends in `/exec`).
4. Click **Save script properties** and leave the box on near its Wi-Fi. It tests the new address and key first and only
   switches if they work. The box then reports "now uses the new address or key".
5. New project: leave the old one in place for a few weeks; the box keeps its address as a spare.
   Leaked key: now set **BOX_KEY** to the same value as MOVE_KEY and delete MOVE_KEY.

## Keys

- **STUDIO_KEY**: for the Studio page. Lets someone change stories.
- **BOX_KEY**: goes on the box's SD card. Only lets someone download story files and hand in a message.
- **FAMILY_KEY**: inside the family recording link. Only lets someone add a recording; it can't see, play or change anything.
  If it leaks, tap **Turn off old links** in the Studio.
- If BOX_KEY leaks: see "Moving the box" above.
- If STUDIO_KEY leaks: in Apps Script, open **Project Settings → Script properties**, delete it, and run `setup` again.
  That creates a new one. Then update the setup link.
