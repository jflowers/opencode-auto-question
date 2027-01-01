# opencode-auto-question

opencode plugin that auto-answers the `question` tool for autonomous agents.
Jev (OpenRouter Decisions API) or LLM JSON-contract decision engines, two-pass
confidence gate with subagent context gathering, human fallback.

- Plugin entry: `src/index.ts`, built to `dist/index.js` (what opencode
  loads). Default export `{ ...Plugin.define({ id, setup }), server }`:
  `server` is the V1 plugin API (opencode 1.18.29+, built against 1.19.x);
  `setup` is the v2 entry (`src/v2.ts`, `@opencode/plugin` 2.7.0). On v2
  the plugin runs headless mode only: `ctx.tool.transform` replaces
  `question`, a permission hook allows it, `ctx.agent.transform` registers
  the bundled agents. The shared decision code reaches v2 sessions through
  `src/v2-client.ts`, a v1-shaped client over `ctx.session` covering only
  the calls headless mode makes. opencode 1.19 may call both entries;
  `setup` stays inert once `server` has run.
- `second_opinion` tool (`src/second-opinion.ts`), registered through the
  `tool` hook when `secondOpinion.enabled`. Its args are plain JSON Schema,
  not Zod: opencode 1.19 passes non-Zod plugin args through as-is (all
  required, unvalidated), which keeps runtime SDK imports type-only;
  `parseSecondOpinionArgs` validates.
- Config: `~/.config/opencode/auto-question.jsonc`, then
  `$OPENCODE_CONFIG_DIR/auto-question.jsonc`; or `AUTO_QUESTION_CONFIG` alone
  (`configSources()` in `src/config.ts`). All optional (template in
  `config/`, schema in `auto-question.schema.json`; `src/schema.test.ts` keeps
  the schema, `DEFAULT_CONFIG` and the template in step). Dewey's
  `dewey gate auto-answer` mirrors these paths to refuse configs that list
  `curator`; keep it in step when config sources change. The plugin itself
  drops human-gated agents after merging every source, so it does not rely
  on Dewey's check.
- Headless mode (`src/headless.ts`, `headless` / `AUTO_QUESTION_HEADLESS`):
  the plugin registers its own `question` tool in place of the built-in one,
  answers in the call per question for every agent, and adds
  `question: allow` to agents in the `config` hook. When a human is needed it
  returns the escalation playbook (`escalation`, `AUTO_QUESTION_ESCALATION`).
  The markers and the `autoQuestion` metadata block are a documented
  contract (gh-hud reads them); change them only with a new `v`.
- Agents: `agents/*.md`, registered by the plugin's `config` hook
  (`src/agents.ts`); a user's settings for an agent of the same name win
  and the bundled definition fills in the rest.
- Log: `~/.local/share/opencode-auto-question/log.txt`, or
  `$AUTO_QUESTION_LOG_DIR`. `bun test` preloads `src/test-preload.ts`
  (`bunfig.toml`), which points it at a temp dir so tests never write to
  the real log.
- Release: in a PR, move the `CHANGELOG.md` entries under the new
  version. There's no version bump: `package.json` holds
  `0.0.0-development`, and the release sets the version from the tag. After it merges, run
  `.github/workflows/publish.yml` from `main` with the tag
  (`gh workflow run publish.yml -f tag=v<version>`); it creates the tag,
  publishes to npm and creates the GitHub release. Don't push the tag
  yourself. It authenticates through
  npm trusted publishing (OIDC: package settings on npmjs.com trust
  `jflowers/opencode-auto-question` + `publish.yml`), so no npm token
  exists or is needed. The package's publishing access disallows tokens;
  publishing by hand needs the maintainer's 2FA. Renaming `publish.yml`
  breaks publishing until the trusted publisher is updated to match.
- `publish.yml` only calls the shared pipeline in
  [`jflowers/ship`](https://github.com/jflowers/ship)
  (`.github/workflows/npm-release.yml`), pinned by commit SHA: org-infra's
  preflight creates the tag, then ship sets `package.json`'s version from it,
  installs (which builds `dist/`), runs the checks listed in `publish.yml`,
  publishes with provenance and creates the GitHub release. Lifecycle
  scripts don't run at publish, so the install's build is what ships.
  Releasing through ship is deliberate; fix the pipeline there and bump the
  pin, rather than moving it back into this repo. Keep the `checks` in `publish.yml` in step with `ci.yml`.

Verify changes with `bun run typecheck && bun test && bun run build && bun run verify:package`,
plus `npm ci --prefix scripts/v2-e2e && bun run test:v2` for the v2 end-to-end
check (the packed package in the pinned v2 binary, `scripts/v2-e2e/package.json`;
bump that pin on purpose and name it in the PR). CI runs all of them on every
pull request: `.github/workflows/ci.yml`.
After changing `src/`, rebuild: a checkout used as a local plugin path loads `dist/`. End-to-end orchestrator tests use
the fake client and stubbed engine in `src/test-harness.ts`. Runtime imports are
type-only (`import type`); the host provides the 1.x plugin SDK. The one
exception is `Plugin.define`, imported from `@opencode/plugin/promise/plugin`
(not the package root, which would bundle `effect`) and bundled into `dist/`.
