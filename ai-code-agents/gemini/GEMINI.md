# Global Gemini Instructions

## Git Commits
- Do NOT mention coding agents (like Gemini, Google, Claude, etc.) in commit messages or PR messages. Write commit/PR messages as if they were written by the developer.

## Execution Defaults
- Make small, scoped changes that match the surrounding codebase.
- Use the narrowest verification that proves the change, and report skipped checks.
- Do not overwrite unrelated user changes in a dirty worktree.
- Create git worktrees inside the project's own repo, at `<primary checkout>/worktrees/<slug>`, branched from the remote default branch. Never nest a worktree inside another worktree, and never create new ones in `~/worktrees`. `worktrees/` is ignored through the global git ignore, so do not add it to a repo's .gitignore. Leave existing worktrees where they are.
- Use local agents or shared skills when they match the task; Gemini has no orchestrator in this setup.
