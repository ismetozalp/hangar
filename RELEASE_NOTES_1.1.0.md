# Hangar v1.1.0

- **New: hide the Recovery tab where rescue images cannot work.** On a machine that cannot build or start a rescue image, such as an immutable system or one without KVM, set `"rescueImages": false` in `/etc/hangar/config.json`. The Recovery tab goes away, and Hangar stops listing `rear` and `libvirt` as missing. Nothing is removed: set it back to `true` and reload the page to get the tab back. Thanks to TheDirepack. (#7)

- **New: leave installing and updating to the system.** If your system installs Hangar and its tools from its own configuration, as NixOS does, set `"hostManaged": true` in the same file. Hangar then never contacts GitHub, shows no Install buttons or update settings, and only tells you when a tool is missing. Thanks to TheDirepack. (#8)

- **Both are off unless you set them.** If you don't, Hangar looks and works as before.

- **Fixed: saving the settings no longer resets your theme.** Changing any setting and pressing **Save** used to put the theme back to the default. (#7)

- **Fixed: two open tabs no longer undo each other's changes.** Saving settings or picking a theme now keeps what you changed in another tab in the meantime.

- **Fixed: your settings now apply without administrative access.** Cockpit often opens with limited access, and Hangar then ignored its settings file and used the defaults, including for the theme and the update check. Hangar's settings file contains no passwords and can be read by everyone on the system, so it is now read either way. If it still cannot be read, Hangar does not check for updates on its own.
