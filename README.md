# Ski stats

A web app for Slopes (`.slopes`) exports. It has no server, no build step and no dependencies.

Open `index.html` in a browser, then drop `.slopes` files or a whole folder onto the page,
or use **Add files** / **Add folder**. Files are read only in that browser tab: nothing is
uploaded or saved, and reloading the page starts empty again.

**Reload** reads everything you added again, for example after exporting another day into the
same folder. In Chrome and Edge on a computer it picks up files added to or removed from a folder
since you added it. In other desktop browsers it reads the same files again, so add new files with
**Add files** / **Add folder** instead. On a phone, Reload opens the folder picker, the same as
**Add folder**: pick your Slopes folder again and new or re-exported days replace the loaded ones.

## Getting your logs out of Slopes

Slopes exports one recorded day at a time. Repeat these steps for each day you want to see.

**iPhone**

1. In Slopes, open the **Logbook** and tap the day.
2. Under the date and location there's a row with **Replay**, **Compare**, **AR** and **•••**. Tap **•••**.
3. Tap **Export As** and choose **Slopes File**.
4. Save it with **Save to Files** (for example to an iCloud Drive folder), or AirDrop it to your Mac.

**Android**

1. In Slopes, open the **Logbook** and tap the day.
2. Tap **⋮** in the top right corner, then **Export As**.
3. Choose **Slopes File**, then save or share it (for example to Downloads or Google Drive).

Then drop the files onto the page. Keeping them all in one folder lets you add them in one go
with **Add folder** or by dropping the folder.

The page also works in a phone browser: tap **Choose files** and pick the exported files.
Picking a whole folder works on iPhone with iOS 18.4 or later; on older versions, pick the files.

The app only reads **Slopes File** exports, not GPX or KMZ.

## Running locally

To serve it over http instead of opening the file directly:

```bash
python3 -m http.server 8765
```

- `parser.js`: unzips `.slopes` in the browser and reads `Metadata.xml` (runs/lifts) and `GPS.csv` (track)
- `charts.js`: small SVG charts
- `app.js`: overview and per-day views

Sessions with the same Slopes ID (for example the same day exported twice) are counted once.
Adding a day that's already loaded replaces it with the newly added copy, so to update a day
(for example on an iPhone, where Reload can't see changed files) export it again and add it.
If one pick holds the same day twice, the more complete copy is used.
Maps use OpenStreetMap / OpenTopoMap / OpenSnowMap tiles, so they need internet access.

## Deploying

`.github/workflows/pages.yml` publishes the app to GitHub Pages on every push to `main`.
In the repo, set **Settings → Pages → Source** to **GitHub Actions** once.
If you add a new file the page needs, also add it to the `cp` line in the workflow.
