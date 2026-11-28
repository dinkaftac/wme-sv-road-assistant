# WME Street View Road Assistant

A manual assistance tool for Waze Map Editors. This script proposes draft segments over Street View coverage gaps. It is designed to assist a human editor, not to mass-edit: **the tool proposes, the editor decides.**

Every draft must be reviewed, aligned to the road centerline, and confirmed against the latest satellite imagery before using WME's native **Save**. **Nothing is ever saved automatically, and no existing road is modified.**

## 🚀 Key Features

- **Street View Coverage Scanning:** Scans the current map viewport for Street View coverage and detects gaps where roads might exist but are not mapped.
- **Smart Rescan (Respects Manual Edits):** If you manually draw, extend, or connect a road in WME, scanning again detects this. It dynamically clears old, invalid candidates in the viewport and rebuilds fresh ones based purely on the current map state.
- **WME Suggestions Import:** Pulls in "Edit Suggestions" (Task Layer) from WME directly into the candidate list.
- **Junction Splitting:** Automatically splits long candidate segments at junction points, respecting local editing standards.
- **Flow & Direction:** Attempts to automatically determine the A-to-B flow of the road based on connected segments. You can manually flip the direction (A/B) or toggle between 2-way (2W) and 1-way (1W) before converting.
- **Safety First (Undo Guard):**
  - The script will **never** save your edits. You must press WME's native Save button.
  - If you click "Convert", it creates *draft* segments.
  - If you try to remove a draft, the script uses WME's native undo stack, but it will **refuse to undo** if you've made other manual edits since creating the draft, protecting you from accidentally losing work.

## 🛠️ How to Use

1. **Zoom In:** Zoom into the map to level 16 or higher (the default minimum, which you can change in Settings).
2. **Scan:** Click the **Scan** button in the "SV Roads" sidebar tab. The script will fetch Street View tiles and draw orange/pink candidate lines over coverage gaps.
3. **Review Candidates:**
   - Use the **Street View** button to toggle the coverage layer.
   - Use the **Guide** button to see exactly which map frame is being scanned.
4. **Adjust:**
   - Click a candidate line on the map or tick the checkbox in the sidebar.
   - Use the `⇄` button to flip the A/B node flow.
   - Use the `2W / 1W` button to toggle one-way status.
5. **Convert:** Press **Convert** and confirm. The script turns ticked candidates into draft segments, up to 10 per click by default. Others stay ticked for the next pass.
6. **Review & Save:** The drafts are *not* connected to roads yet. You must align them, connect them to existing junctions, and then press **WME's native Save button**.

## 🧠 The "Rescan" Workflow

When you click **Scan** or **Import SUG**:

1. The script takes a snapshot of the current map viewport.
2. It identifies any existing candidates in the frame.
3. It **deletes** those old candidates from the script's internal state.
4. It builds brand-new candidates based on the exact roads and gaps currently visible.

*If you manually extend a road to cover a gap, the next time you hit "Scan", the script will see your new road and will no longer generate a candidate there. It also preserves your ticked checkboxes and 1W/2W settings if the refreshed candidate matches the old one.*

Use **Remove** to delete ticked items. **Restore removed candidate(s)** brings removed candidates back.

## 🔁 Editing Workflow

- **Direct** (default): Convert, edit and save, repeating freely.
- **Gated:** After a Convert pass, Convert is paused until those drafts are saved.

If Convert gets stuck, use **Force reset conversion state** in Settings.

## ⚠️ Editing Rules & Guardrails

- **Manual Review is Mandatory:** Generated geometry comes from tracing Street View coverage gaps. It is **not** final. You must align it to the actual road centerline and verify against satellite imagery.
- **Unsaved Edit Reminder:** The script defaults to reminding you when you reach **30 unsaved edits** (customizable in settings). It will not stop you, but it is highly recommended to save frequently to prevent WME from timing out or rejecting the save.
- **Undo Protection:** If you try to remove a generated segment, the script will check WME's pending edit count. If other edits were made after the draft was created, it will refuse to undo it automatically to protect your other work. You will need to press `Ctrl+Z` in WME manually.

## ⚙️ Settings

Settings are saved when changed. The main ones are:

| Setting | Default | What it does |
|---|---|---|
| Min map zoom to scan | 16 | Lowest zoom used for scanning |
| Detection radius (m) | 20 | How far to look for existing roads when finding a gap |
| Min candidate length (m) | 30 | Ignores shorter gaps |
| Drafts per sub-batch | 1 | Number of drafts created before each pause |
| Drafts per convert click | 10 (max 50) | Limit for one Convert click |
| Unsaved edits reminder | 30 (0 = never) | Reminds you to save |
| Road type | Street | Type given to new drafts |
| Split candidates at junctions | On | Splits long candidates at junctions |
| Auto scan resolution | On | Scans the whole window within the tile budget (40) |
| Editing Workflow | Direct | Direct or Gated, described above |

Settings also include timing options, **Debug logging** and **Copy last 200 log lines**.

## 📦 Installation

1. Install a userscript manager like [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/).
2. Open [wme-sv-road-assistant.user.js](https://raw.githubusercontent.com/dinkaftac/wme-sv-road-assistant/main/wme-sv-road-assistant.user.js) and confirm the installation. Your userscript manager can then check for updates.
3. Reload the [Waze Map Editor](https://www.waze.com/editor) and open the **SV Roads** sidebar tab.

The script downloads Street View coverage tiles from Google (`mts0` to `mts3.google.com`).

## 🛡️ License

MIT License. See `LICENSE` for details.
*This script is not affiliated with or endorsed by Waze or Google.*
