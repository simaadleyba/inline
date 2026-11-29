# Installing Inline

About five minutes. You need a Mac running macOS 13.5 (Ventura) or newer.

## 1. Download the right file

Inline comes in two versions. To check which one you need, click the **Apple menu** () in the top-left corner and choose **About This Mac**:

- If it says **Chip: Apple M1** (or M2, M3, M4, ...), download **Inline-AppleSilicon.dmg**.
- If it says **Processor: Intel**, download **Inline-Intel.dmg**.

Both are on the [Releases page](https://github.com/simaadleyba/inline/releases/latest), under "Assets".

## 2. Put it in Applications

1. Double-click the downloaded `.dmg`. A window opens showing **Inline** and an **Applications** folder.
2. Drag **Inline** onto **Applications**.
3. Eject the disk image (the eject button next to "Inline" in Finder's sidebar). You can delete the `.dmg` afterwards.

Open Inline from Applications, not from the disk image window. If you open it from the disk image, it will ask you to move it first.

## 3. Open it the first time

Inline isn't from the App Store and isn't signed with a paid Apple developer account, so macOS blocks it the first time:

1. Open **Applications** and double-click **Inline**. macOS says it can't verify the app. Click **Done** (or **OK**). Don't move it to the Trash.
2. Open **System Settings** → **Privacy & Security** and scroll down to the **Security** section. You'll see a line saying *"Inline" was blocked*. Click **Open Anyway**, then confirm with your password or Touch ID.
3. Open Inline again and click **Open** if asked.

You only do this once. After that it opens normally, and you can drag it to your Dock.

If the **Open Anyway** button doesn't appear, open **Terminal** (in Applications → Utilities), paste this line, press Return, and open Inline again:

```sh
xattr -dr com.apple.quarantine /Applications/Inline.app
```

## 4. Set it up

Inline walks you through three short steps the first time:

1. **AI.** Choose how Inline talks to Claude:
   - **Claude Code**, if you have a paid Claude plan (Pro or Max). If it isn't installed yet, Inline shows two Terminal commands to copy: one installs Claude Code, the other (`claude`) signs you in through your browser. Then click **I did that**.
   - **An API key** from [console.anthropic.com](https://console.anthropic.com/settings/keys). This is billed per question, separately from a Claude plan.
2. **Library.** If you use Zotero, Inline finds your library. Otherwise pick a folder for your PDFs (the default is `Documents/Inline Papers`). Your PDFs are read where they are; nothing gets moved.
3. **Notion** (optional). Paste a Notion integration secret and a page link if you want your notes copied to Notion. You can skip this.

macOS may ask whether Inline can access your Documents, Desktop or Downloads folder. Click **Allow**, so it can read your papers and save your notes.

## Using it in a browser

While Inline is running, it also works in any browser at **http://localhost:8110**. Bookmark it. Closing the Inline window keeps it running for your browser; **Inline → Quit Inline** (`⌘Q`) stops it. If you open the bookmark while Inline isn't running, click **Start Inline** on that page.

## Updating

When a new version is out, Inline shows a small **"Inline x.y is available"** box in the corner (it checks GitHub each time it opens, and every few hours while it runs). Click **Download**, open the `.dmg`, drag Inline to Applications again and choose **Replace**. Your settings, notes and papers are kept: they're stored outside the app.

Because the app isn't signed by Apple, macOS blocks each new version once: repeat the **Open Anyway** step from section 3.

## Uninstalling

Drag **Inline** from Applications to the Trash. To also remove its settings and reading data, delete the folder `~/Library/Application Support/Inline` (in Finder: **Go** → **Go to Folder…**, paste the path). Your papers and notes folders are left alone.
