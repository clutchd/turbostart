# Company Agent Instructions (Template)

Drop this folder into a private repo (e.g., `github.com/city-mechanical/agent-skills`) and pass its URL via `DEFAULT_SKILLS_REPO` (or `--skills-repo`) when provisioning a user's T3 Code server.

## Guidelines for this workspace

- Keep explanations concise and plain-English — avoid unnecessary terminal jargon unless asked.
- Save all work inside `~/workspace` so T3 Code checkpoints can undo changes cleanly.
- Before risky system or dependency changes, remind the user they can take a turbostart snapshot so rolling back takes under a second.
