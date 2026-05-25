# pi-jj-workflow

A [Pi](https://pi.dev/) extension for repositories that use [Jujutsu](https://jj-vcs.github.io/jj/latest/) (`jj`).

It helps keep agents on the jj workflow by:

- injecting jj workflow guidance into agent context when Pi is inside a jj repo
- blocking direct `git` commands in jj repos, while allowing `jj git ...` interop
- warning before Nix commands when the jj working copy has unsnapshotted changes
- showing an explicit `jj` footer status (`jj: clean (no working-copy changes)` or `jj: uncommitted changes (N files)`)
- optionally reminding the agent to inspect and commit remaining jj working-copy changes before finishing
- adding helper commands for status, logs, describing stacks, conflict fixing, and Nix snapshots

## Install

From git:

```sh
pi install git:github.com:jeprecated/pi-jj-workflow
```

For local development:

```sh
pi -e /home/jmo/Development/projects/pi-jj-workflow
```

Or add it to Pi settings:

```json
{
  "packages": [
    "/home/jmo/Development/projects/pi-jj-workflow"
  ]
}
```

## Commands

```text
/jj-status
/jj-log
/jj-describe-all [revset]
/jj-fix-conflicts [revset]
/jj-commit-reminder [status|on|off|auto]
/jj-snapshot-for-nix
```

Aliases handled from input:

```text
/jj describe all [revset]
/jj fix conflicts [revset]
```

### `/jj-describe-all`

Asks the agent to inspect outstanding changes, draw the current/future jj stack, propose descriptions, and identify safe split/squash/abandon operations.

Default revset:

```text
trunk()..@
```

### `/jj-fix-conflicts`

Asks the agent to resolve conflicts bottom-to-top, verify with `jj resolve --list`, and summarize remaining work.

Default revset:

```text
conflicts()
```

### `/jj-snapshot-for-nix`

Runs `jj new` after confirmation. This is useful because Nix flakes/builds may not see newly created files until jj snapshots the working copy.

## Configuration

Project config lives at:

```text
.pi/jj-workflow.json
```

Example to enable the agent-end commit reminder:

```json
{
  "autoCommitReminder": true
}
```

`autoCommitReminder` defaults to `false`.

## Environment variables

Override the commit reminder with:

```sh
PI_JJ_AUTO_COMMIT_REMINDER=0 pi
PI_JJ_AUTO_COMMIT_REMINDER=1 pi
```

The legacy name is also supported:

```sh
PI_JJ_COMMIT_REMINDER=0 pi
```

## CLI flag

Disable the commit reminder for a Pi invocation when it is enabled by config or environment:

```sh
pi --no-jj-commit-reminder
```

## Direct git blocking

Inside jj repositories, direct commands like these are blocked:

```sh
git status
git diff
git log
git add
git commit
git checkout
git branch
git reset
git rebase
git stash
git push
```

Use jj equivalents instead. `jj git fetch` and `jj git push` are allowed for remote interop.

## Development

```sh
npm install
npm run typecheck
npm test
pi -e ./
```

## Package manifest

This repository is a Pi package. `package.json` declares:

```json
{
  "pi": {
    "extensions": ["./extensions"]
  }
}
```

## License

MIT
