# Plugback 2.0: sync decisions, not a list

Status: approved. Date: 2026-12-24.

## Why

The saved list only says what should be installed. When an installed plugin isn't in it, Plugback has to guess why: removed elsewhere, never synced, or the list was lost. A wrong guess deletes files or brings back something the user removed. Several recent fixes each patched one such guess.

## The rule

**If a community plugin or theme is installed and you never removed it, it belongs in the list. Plugback only removes something you removed on one of your devices.**

"Community" means it is in Obsidian's public directory. "The list" is Plugback's own `data.json`.

## Goals

- Never uninstall something the user didn't remove.
- Devices that keep syncing end up with the same plugins and themes.
- Joining, combining, or losing a list needs no hand editing.
- Existing sync rules keep working: one file, `.obsidian/plugins/plugback/data.json`.

## Not goals

- Syncing versions, plugin settings, or which plugins are enabled.
- Different sets of plugins on different devices.
- Installing plugins or themes that aren't in the community directory.

It has failed if a user loses a plugin folder they didn't choose to remove, even if all devices match.

## Approaches

1. **Record each decision in the one shared file (chosen).** Removals are written down, so nothing is guessed. The file format changes, so all devices must update.
2. **Keep the current list and add more device memory.** Smaller change, but a new device still can't tell "removed" from "never synced".
3. **One file per device.** No two devices write the same file, so there are no conflicts. It needs new sync rules from every user, and more files to clean up.

The user chose the behaviour in "The rule". The number scheme below is a design proposal.

## The list file

```json
{
	"schemaVersion": 2,
	"plugin:calendar": 1,
	"plugin:old-plugin": 2,
	"theme:Minimal": 3
}
```

- Each item has a number that only goes up. **Odd means installed, even means removed.**
- No entry means no decision was ever made.
- To merge two versions, keep the higher number for each item. Two versions can never tie with different meanings.
- Keys are sorted, one per line, so Git changes stay small.
- Each item is a top-level key because [Obsidian Sync merges settings files by key](https://obsidian.md/help/sync/troubleshoot). Its documentation doesn't say whether nested keys are merged.
- Removed entries are kept forever. They are tiny, and deleting them would bring the guessing back.
- Plugback and Plugback Seed never appear in the file.

## What each device remembers

One map in Obsidian's per-vault local storage, `applied`: for each item, the last number this device carried out. It replaces `initialized`, `sequence`, and `pending` from 1.x.

It does two jobs:

- **It tells a leftover from a reinstall.** If the list says removed and this device already carried that out, a copy found now was reinstalled by the user.
- **It repairs the list.** If the file is lost or overwritten by an older version, the device puts its own numbers back at the next check.

## What a check does

1. Read the list and the community directory, and look at what is installed.
2. Drop remembered items that are in neither the directory nor the list. This keeps private plugins out.
3. For each item, `n` is the higher of the list's number and `applied` (0 if neither has it).
4. Apply this table:

| Installed here? | `n`                       | Action                                              |
| --------------- | ------------------------- | --------------------------------------------------- |
| Yes             | 0, in the directory       | Set `n` to 1: add it to the list                    |
| Yes             | 0, not in the directory   | Leave it alone and don't record it                  |
| Yes             | odd                       | Nothing to do                                       |
| Yes             | even, equal to `applied`  | The user reinstalled it: raise `n` by 1             |
| Yes             | even, higher than applied | Remove it, even if the directory no longer lists it |
| No              | odd                       | Install or repair it                                |
| No              | even or 0                 | Nothing to do                                       |

5. Save the list if it changed, before installing or removing anything. Merge with the file's latest contents inside the same write.
6. After each item is confirmed on disk, set `applied` to `n`. A failed item keeps its old number, so the next check tries again.

An item missing from disk is **never** treated as a removal. It may be a half-finished sync or a damaged install, so it gets repaired, as today.

### When the user uninstalls something

Plugback already observes Obsidian's uninstall action. When it succeeds, set `applied` straight away to the next even number above the highest number known for that item: `applied` or the last list read. This works offline, and the next check adds it to the list. Removals that Plugback itself performs are not recorded this way.

Installs need no recording, because the next check finds them on disk. Updating a plugin no longer counts as a decision.

## Conflicts

- **Git conflict markers in the file:** read every item from both sides, keep the higher number for each, and save a clean file. The user still has to finish the merge in Git.
- **A tool that keeps only one version** (such as Syncthing): the overwritten device puts its numbers back at its next check. Conflict copies don't need to be read.
- **The same key appearing twice** after a Git merge: keep the higher number. Normal JSON parsing keeps the last one, so values must be read from the text.
- **Any other damage, or a newer format:** stop, change nothing, and show the error, as today.

If two devices decide differently before syncing, the higher number wins. For example, one device removes a plugin (2) while another removes and reinstalls it (3): it stays installed.

## Moving from 1.x

- **List:** each item in the old list becomes 1. Two devices converting the same list get the same result.
- **Device:** the old state is ignored and replaced. An uninstall still in `pending` is forgotten, so the item is installed again.
- **Devices still on 1.x** stop with "unsupported format" and change nothing until they are updated. Uninstalls made on them in the meantime are not recorded.
- **A recent removal can come back once.** An old list doesn't say what was removed. If a device hasn't yet carried out a removal when it updates, it adds that plugin back. Release notes should say: let all devices sync, then update.
- **A conflict that mixes both formats:** use the version 2 entries. If there are none, stop with an error.
- There is no way back to 1.x without restoring an old `data.json`. Release notes should suggest keeping a copy.

## What the user sees

- **Add from this device** goes away, because it happens at every check.
- The "list is missing" error goes away, because the list is rebuilt.
- Notices say what happened, instead of "synced" for everything:
  - "Plugback: installed 2 plugins."
  - "Plugback: removed 1 plugin."
  - "Plugback: added 3 plugins from this device to your list."
- The inventory shows installed items only. Removed entries are hidden.
- README: delete "Combine existing setups", and rewrite the first-use, FAQ, recovery, and uninstall text around the rule.

## Accepted limits

- An old plugin on one device spreads to the others until it is uninstalled once.
- A plugin uninstalled while Plugback is off, or by deleting its folder, is installed again. A missing folder is not proof of a removal, and treating it as one could uninstall plugins on every device.
- If a removed community plugin exists on a device that has no memory, such as a new one, it is removed there too. The user did remove it, but that copy's settings are lost.
- If the list and every device's memory are lost, past removals are forgotten.

## What stays

Downloading, version choice, repair, desktop-only handling, activation after install, Plugback Seed, and the settings layout. Checks must still stop safely when something changes halfway through.

## Release

2.0 is the next release. There is no 1.0.3 in between, so no bridge code is needed. Until 2.0 ships, 1.0.2 users can still lose a private plugin when it becomes listed.

The uncommitted fixes made for 1.0.3 are used like this:

- **Kept:** activation after an interrupted install, remembering failed version lookups, the "Desktop only" label, the old-format theme message, the Seed version check, and pinned workflow actions.
- **Replaced by this design:** the `unlisted` tracking, and "Add from this device" rebuilding a missing list.

## How to test it

- One test per row of the table, for plugins and themes.
- Conversion of the 1.x list, ignoring 1.x device state, and conflicts that mix formats.
- Git markers (including the three-way style), duplicate keys, and damaged files.
- An interruption or failed save at each step, followed by a normal check.
- Keep a random test with several devices. After syncing settles, all devices must match, and nothing may be removed that no device's user uninstalled.

A throwaway simulation of these rules ran 14,150 random histories of three devices, once with merging and once with whole-file overwriting. Histories included lost lists, failed actions, and a private plugin becoming listed. Both conditions held every time. It did not cover conversion from 1.x or uninstalling while Plugback is off.

## Left to the builder

Function names, file layout, and exact wording of messages. The new rules should be one pure function that takes the list, `applied`, the directory, and what is installed, and returns the new list and the actions.
