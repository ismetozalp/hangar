# Hangar v1.0.11

- **Fixed: S3, Backblaze B2, Azure and Google Cloud repositories now work everywhere.** The storage keys you enter in the repository form were not passed to restic, so the Logbook and the Repositories page failed with "no credentials found", and so did scheduled backups of repositories created in the form. Your existing repositories start working after the update without any change. Keys written by hand into a repository file keep working, and editing such a repository no longer loses them. **If you use one of these services, check on the Overview that your backups ran.** (#4)

- **Rescue images can open cloud repositories.** The rescue image now carries the storage keys it needs to restore from S3, B2, Azure or Google Cloud. **Save the Recovery page and build a new image after updating**, and again whenever you change the keys. The image contains these keys, so keep it as safe as a password.

- **Stopping a backup no longer leaves a lock behind.** restic is now asked to stop and gets up to 60 seconds to remove its lock, so the next cleanup of old snapshots is not blocked. Thanks to TheDirepack. (#5)

- **Every run now tells you what happened.** A command before or after the backup that fails, a container that cannot be stopped, and a run stopped at any point are now recorded, where the page used to go on showing the result of the run before. Hangar also remembers when the last complete backup was, across later failures. Thanks to TheDirepack. (#6)

- **Changed: a stopped backup exits with 130 instead of 2.** This only matters if you have your own scripts around `hangar-run`: they can now tell a stopped run from a failed one. `hangar-run --print-plan` also no longer prints storage keys.
