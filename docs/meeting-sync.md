# Meeting sync between Macs

Yogurt can keep the same meetings on several Macs through a shared folder, such as one in iCloud Drive. The database stays on each Mac and never goes in the folder. Only finished meetings travel.

Add a `sync` block to `settings.json` (`~/Library/Application Support/Yogurt/settings.json`) on every Mac, naming the same folder:

```json
"sync": { "folder": "~/Library/Mobile Documents/com~apple~CloudDocs/Yogurt Sync" }
```

`YOGURT_SYNC_FOLDER` overrides the file. No restart is needed: Yogurt reads the setting every 30 seconds.

How it works:

- Each Mac writes into its own subfolder (its name plus a random part), one folder per meeting: `meeting.json` with the meeting's rows and when it was last edited, and `audio/` with its recordings.
- Each Mac reads the other Macs' subfolders and takes a meeting whose last edit is newer than its own copy, whole. Newest edit wins per meeting, by the edit time on the Mac that made it.
- A meeting is sent once it is done: not while it records, transcribes or writes notes. A meeting that was only prepared from the calendar stays on its Mac.
- Recordings are copied into the folder once, by the first Mac that has them. A meeting waits until all its recordings have arrived in the folder.
- Title, notes, transcript, attendees, folders it is in and the Trash all count as edits. Opening a meeting does not.
- A meeting deleted for good is deleted on the other Macs too.
- A folder already on a Mac keeps its own name and look. A new one arrives with the first meeting in it.
- Search is rebuilt on the Mac that takes a meeting. Chats across meetings stay on their Mac.

What sync knows (the edit clock, the version each Mac holds, the Mac's subfolder name) lives in `sync_*` tables in the database and is left out of backups.
