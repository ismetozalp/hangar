# Hangar v1.0.9

- **Manual backups keep running after you close the page.** "Back up now" now hands the job to Hangar's systemd service instead of running it inside the Cockpit tab, so refreshing, navigating away, or losing your connection no longer stops a backup in progress. Reopen the page and it reconnects to the running backup.

- **Live progress is back in full detail.** While a backup runs you again see the file counts and estimated sizes restic reports ("20043 of 60000 files · 1 GiB of 3 GiB"), updating as it discovers more to copy — reconstructed from the service's own progress, not the browser session.

- **No more white flash on startup.** In a dark Cockpit, Hangar now paints in the right theme before anything appears, and keeps the interface hidden until it is ready, so you no longer see a white flash or a moment of unstyled content. If the interface ever fails to load, you get a clear message instead of a blank page.

- **A missing repository is caught right away.** Starting a backup whose repository is gone or unreadable now tells you so immediately ("Repository not usable"), instead of handing off a run that quietly fails.

- **A failed run no longer looks like a success.** If a backup fails before it can record a result, the job list now shows "Last run failed" rather than continuing to display the previous success.

- **Smoother progress updates.** The live progress figure no longer jumps backwards when status checks arrive out of order.
