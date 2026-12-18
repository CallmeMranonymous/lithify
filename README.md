# Lithify

**Lithify turns loose JavaScript into solid TypeScript.**

Lithify migrates a JavaScript codebase to strict TypeScript automatically:
Claude writes a repo-specific recipe once, cheap open models (through Nexus
Auto) apply it to every file, the TypeScript compiler checks every file, and
failures get a targeted repair that feeds new rules back into the recipe.

> Work in progress — see [PLAN.md](PLAN.md) for the build plan and milestones.
