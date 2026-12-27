# Hangar v1.0.12

- **Fixed: the Overview no longer blinks while a backup is running.** The page updates itself every few seconds during a backup, and each time the repository size and snapshot count dropped to "0 B in 0 snapshot(s)" for a moment before coming back. The numbers now stay on screen while the page updates. Your backups were never affected; only the display was wrong.

- **The backup status stays put too.** The "Backup running" badge no longer switches to "Checking…" every few seconds. You only see "Checking…" when you press **Refresh** yourself.

- **An older size stays visible during a backup.** A repository cannot be measured while a backup is running, so the page now keeps showing the last known size and when it was measured, instead of flashing an empty placeholder.
