# Coding agent

Run an iterative coding task from a linked Git repository using a Claude model
allowed by your InstantDev organization. Use `instantdev login`,
`instantdev init`, and `instantdev connect claude` to set up the CLI.

```sh
instantdev run --agent "Find where task summaries are formatted and add a status label"
instantdev run --agent --verification-image instantdev-checks:local "Add tests for task summaries"
```

The agent starts from the committed checkout in a task worktree and displays
its location. Use `git -C <worktree> diff HEAD` for uncommitted changes and
`git -C <worktree> show HEAD` for a verified task commit. The agent records
file changes and verification events on the task. Ctrl-C cancels a foreground
run. Server cancel and pause are observed on the next lease heartbeat. A
paused run stops and its worktree remains available for inspection.

The assistant can list and search source, read file ranges, and patch an exact
snippet at a known file revision. The server controls available tools, write
paths, approvals and the per-prompt token budget. Agent mode bypasses response
caching. A run is capped at 20 model turns, 40 tool calls and 10 minutes.

## Verification image

Supply a trusted, locally available Linux Docker image via
`--verification-image`. The runtime mounts the task worktree read-only at
`/workspace` with networking disabled and runs one of two fixed commands,
`npm test` or `npm run typecheck`. Provide project-specific dependencies in the
image. If your build needs writable files or a workspace-local dependency
tree, configure the image entrypoint to prepare a scratch copy under `/tmp`
and execute the requested check there. The entrypoint runs as UID 1000 and
must propagate the check's exit code.

An edit without a passing check after the last patch stays in the worktree
for review. The CLI exits with a verification failure in this case, including
when no image was selected. Successful verification allows InstantDev to
commit the final edits to the task branch.
