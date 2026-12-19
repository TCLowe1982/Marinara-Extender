# Marinara Extender v1.3: nothing to install inside Marinara

Marinara 2.3.4 removed browser extensions, and v1.2 relied on one. If your characters stopped remembering after you
updated Marinara, this release fixes that. The Memory Extender now works beside Marinara on its own.

**Your memories and settings are kept.** You need Marinara 2.3.4 or later.

## Updating from v1.2

1. Close the Memory Extender launcher window.
2. Run `Marinara_Extender_Update.bat`. If you installed from a ZIP, download the new one and copy it over your install.
3. Start Marinara, and run `Marinara_Extender_Start.bat` if it isn't already open.

Then open <http://127.0.0.1:3001/setup>. It shows which version is running and whether it is connected to Marinara.

On macOS or Linux, stop the server, then run `git pull`, `npm install`, `npm run build` and `npm start`.

## What's new

- **Remembering just works.** Start the Memory Extender and Marinara in either order, and new chats are remembered.
- **A memory browser.** Press `M` in the launcher, or open <http://127.0.0.1:3001/memory>. You can read, edit, delete
  and restore memories, and see why each one was recalled.
- **Past chats.** The Memory Extender can read back through your chat history from a date you choose. There is no button
  for it yet; the README has the command.
- **You can see which version you have**, and whether a newer one is out.

## What's better

- Memories are saved whole. Ones containing brackets or quotation marks used to be cut short.
- Characters can recall a new memory by the names mentioned in it, not only by its one-line summary.
- Characters invent less. The analyzer used to mistake timestamps for people, and sometimes saved our own example
  text as something that had happened.
- Swiping to a new reply sets aside what the discarded one taught.
- `[remember: ...]` and `[bookmark: ...]` commands are hidden in chat again.

Memories that v1.2 already saved cut short are not repaired by updating. You can fix them in the memory browser.

## What's missing for now

- **The `≡` panel inside Marinara is gone**, along with its import screen.
- **New scene recaps aren't created.** The old extension sent them when a scene ended. Recaps you already have are
  still used.

## Security

Every known vulnerability in the libraries we use has been cleared. If you installed from a ZIP, the launcher now
updates those libraries for you.

The full list of changes is in the [changelog](../../CHANGELOG.md).
