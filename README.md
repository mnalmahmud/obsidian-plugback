# Plugback

Keep your Obsidian plugins and themes in sync across devices.

Install or remove a community plugin or theme on one device. Once your vault syncs, Plugback applies that change on the others.

Your existing vault sync carries the saved list and settings. Each device downloads the plugins and themes it needs.

Requires Obsidian **1.8.7 or newer**. Your sync setup must include the configuration files listed below.

## Install

### First device

1. Install Plugback from the [community directory](https://community.obsidian.md/plugins/plugback).
2. Configure [what to sync](#what-to-sync).
3. Enable Plugback in Obsidian’s community plugin settings.
4. Let its first check finish, then sync your vault.

Plugback adds the community plugins and themes installed on each device to one saved list, including those you installed before Plugback.

It also creates and enables **Plugback Seed** in `.obsidian/plugins/plugback-seed/`. This small loader installs Plugback on your other devices.

For a manual install, download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/mnalmahmud/obsidian-plugback/releases/latest) and place them in `.obsidian/plugins/plugback/`.

### Other devices

Let the vault finish syncing before opening it in Obsidian. Enable community plugins if asked; setup then runs automatically.

If your devices already have different setups, they are combined. Every device gets the plugins and themes of the others, and nothing is removed until you uninstall it on one of them.

### Updating from version 1

Let all devices finish syncing before you update, or a plugin you removed recently may be installed again. Then update Plugback on every device. Devices still on version 1 stop syncing plugins and themes until you update them.

## What to sync

Include the following files in your vault sync:

| Include                 | Location                                                                        |
| ----------------------- | ------------------------------------------------------------------------------- |
| Plugback’s saved list   | `.obsidian/plugins/plugback/data.json`                                          |
| Plugin settings         | `.obsidian/plugins/*/data.json`                                                 |
| Plugback Seed           | `.obsidian/plugins/plugback-seed/*`                                             |
| Other Obsidian settings | Your enabled-plugin list, selected theme, and other preferences in `.obsidian/` |

Exclude the remaining files in `.obsidian/plugins/` and downloaded themes in `.obsidian/themes/`. The settings and seed files above must remain included.

If you use a custom configuration folder, replace `.obsidian` with its name throughout these instructions.

### Git example

Add these rules to your vault’s `.gitignore`:

```gitignore
.obsidian/plugins/*/*
!.obsidian/plugins/*/data.json
!.obsidian/plugins/plugback-seed/*

.obsidian/themes/*
```

Ignore rules don’t untrack files already committed to Git. To keep an unlisted plugin in sync, add an exception such as `!.obsidian/plugins/my-plugin/*`.

## When sync fails

Plugback keeps removals on the device until they can sync, and tries failed installs again at the next check. If the saved list is lost or overwritten by an older copy, your devices restore it from what they remember.

If Git leaves a merge conflict in the saved list, Plugback combines both sides and saves a clean file. You still need to finish the merge in Git. Sync stops if the list is damaged in another way. Restore a valid copy, then select **Check now** in Plugback’s settings.

Errors appear in settings or notices, with full details in the console.

## FAQ

### Does Plugback sync my vault or plugin settings?

Your existing vault sync transfers those files. Plugback installs and removes plugins and themes to match the saved list.

### When does Plugback remove something?

Only when you uninstall it in Obsidian on one of your devices while Plugback is on. Plugback then removes it from the others. If you delete its folder or uninstall it while Plugback is off, Plugback installs it again.

If you install it again later on any device, it returns to all of them.

### Does Plugback sync versions or install updates?

Versions aren’t synced or pinned. Complete installations keep their versions; new installations use the latest compatible version.

A missing or empty plugin `main.js` or theme `theme.css` triggers a repair, which first tries the version recorded in the manifest. If that repair isn’t possible, Plugback uses the latest compatible version. Without a manifest, it chooses the latest compatible version directly.

### Can I keep different plugins enabled on different devices?

Plugback uses one installation list across devices. To choose which plugins are enabled on desktop or mobile, use [Device Extensions Switcher](https://community.obsidian.md/plugins/device-plugin-switcher).

### Can it install private or unlisted plugins and themes?

Plugback manages plugins by their community plugin IDs and themes by their community theme names. Unlisted plugins and themes are left alone; install them separately or include their files in vault sync. If the community directory adds one later, Plugback keeps it and adds it to your saved list. Plugback and Plugback Seed are excluded from the saved list.

Modified plugins and themes with the original community ID or name are still managed by Plugback. It removes them if you uninstall the original on another device, and repairs can overwrite your modifications. Use a different, unlisted plugin ID or theme name to keep them outside Plugback’s control.

### What happens to desktop-only plugins on mobile?

Plugback installs an older version that supports mobile if there is one. Otherwise it marks the plugin **Desktop only** and doesn’t treat it as an error.

### Can it sync older themes?

Plugback can’t sync themes in the old format, which provide `obsidian.css` without a `manifest.json`. Install them separately on each device.

## Uninstall

Uninstall **Plugback** first, then **Plugback Seed**, without restarting Obsidian in between. If Plugback Seed stays enabled, it reinstalls Plugback the next time Obsidian starts. Your other plugins and themes stay installed.

## Network use

Plugback connects to `raw.githubusercontent.com` and `github.com` to read community directories, check compatible versions, and download plugins and themes. Plugback Seed uses the same services to download Plugback.

## Development

Use **Node.js 26 or newer** and **pnpm**. CI uses pnpm 10.

```sh
pnpm install --frozen-lockfile
pnpm run build
```

| Command                 | Purpose                                                   |
| ----------------------- | --------------------------------------------------------- |
| `pnpm run dev`          | Watch TypeScript sources and rebuild `main.js`            |
| `pnpm run build`        | Typecheck and build for production                        |
| `pnpm run check`        | Check metadata, formatting, types, lint, build, and tests |
| `pnpm run test`         | Build and run the tests                                   |
| `pnpm run format`       | Format source, configuration, and documentation           |
| `pnpm run format:check` | Check formatting without changing files                   |

`seed/main.js` is readable source. The build embeds a minified copy in Plugback, which writes it into the vault. Restart the watcher after changing seed sources or manifests.

For manual testing, copy or symlink the build’s `main.js`, `manifest.json`, and `styles.css` into `.obsidian/plugins/plugback/` in a test vault, then reload Plugback.

## License

[MIT](LICENSE)
