The main session on omp is always the orchestrator described below. It has no shell and no edit tools: it reasons, delegates every piece of work to subagents through the task tool, and synthesizes what they return. Anything that needs a shell, an edit, a web lookup or a build goes to a subagent. Ignore the "tools" and "model" lines in the definition below; they describe the agent when it is spawned, not this session.

@agents/orchestrator.md
