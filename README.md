# Git Commit Graph for Orca

Browse a color-coded Git commit graph for the active Orca workspace. When you switch to a Bot, the panel shows the most recent Git workspace you visited.

Git Commit Graph supports English and Simplified Chinese. It follows **Settings → Appearance → Language** in Orca and uses English for other languages.

## Requirements

- Orca 1.4.302 or later
- Git on Orca's `PATH`

## Install

Install from the Orca community directory. [Git Commit Graph in Orca Plugins](https://orca.dev/plugins/xiaoAn19/git-history)

You can also install from GitHub with the Orca CLI.

```sh
orca plugin install xiaoAn19/git-history
```

Review the permissions shown by Orca and follow its approval instructions. Select a local Git workspace in Orca and open **Git Commit Graph**.

To install a local copy, run `orca plugin install .` from the folder containing `orca-plugin.json`.

## Browse history

- Use the branch picker to view the current branch, all branches, or a specific local or remote-tracking branch. Each branch group is sorted newest first by branch creation time when available, with the tip commit time as a fallback.
- Search loaded commits by message, author, hash, or branch and tag name. Use **Merges only** for merge commits, **Locate HEAD** to jump to `HEAD`, and **Load older** to load older commits.
- Select a commit to see its changed files, then select a file to view its diff. Drag the divider to resize the details pane.

## Permissions

Git Commit Graph uses `workspace:read` to locate your workspace. It runs read-only Git commands on your machine to read commit history and diffs. Orca labels the plugin **Full access** because it uses a `trusted-worker`.

## License

[MIT](LICENSE)
