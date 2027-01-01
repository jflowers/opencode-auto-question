import type { ToolContext } from "@opencode-ai/plugin"
import type { Plugin as PluginV2 } from "@opencode/plugin"
import { loadBundledAgents, type AgentDefinition } from "./agents"
import { AgentTracker } from "./detect"
import { headlessQuestionTool, isInternalAgent, QUESTION_TOOL } from "./headless"
import { log } from "./log"
import type { HandlerDeps } from "./orchestrator"
import { loadPluginConfig } from "./startup"
import type { Config } from "./types"
import { v1InputFromV2, type V2SessionApi } from "./v2-client"

const V2_NOT_HEADLESS =
  "auto-question answers questions on opencode v2 in headless mode only (set `headless: true`, or AUTO_QUESTION_HEADLESS=1); " +
  "without it the plugin is inactive here and questions are left for a human."

/**
 * Process-wide marker that a 1.x host called `server`. It lives on globalThis
 * rather than in module state because the 1.x and v2 loaders may each import
 * their own copy of this module.
 */
const SERVER_LOADED = Symbol.for("opencode-auto-question.server-loaded")

export function markServerLoaded(): void {
  ;(globalThis as Record<symbol, unknown>)[SERVER_LOADED] = true
}

export function serverLoaded(): boolean {
  return (globalThis as Record<symbol, unknown>)[SERVER_LOADED] === true
}

/** How long `setup` waits for a 1.x host to call `server` before warning that it is inactive. */
export const V2_GRACE_MS = 15_000

/** The parts of the v2 plugin context the plugin uses. `PluginV2.Context` satisfies it; tests fake it. */
export interface V2Context {
  readonly location: { readonly directory: string }
  readonly session: V2SessionApi
  readonly tool: { readonly transform: (callback: (editor: V2ToolEditor) => void) => Promise<unknown> }
  readonly agent: { readonly transform: (callback: (editor: V2AgentEditor) => void) => Promise<unknown> }
  readonly permission: {
    readonly hook: (name: "evaluate", callback: (event: V2PermissionEvaluation) => void | Promise<void>) => Promise<unknown>
  }
}

export interface V2ToolEditor {
  add(tool: V2Tool): void
  remove(id: string): void
}

export interface V2Tool {
  name: string
  description: string
  options?: { codemode?: boolean }
  input: Record<string, unknown>
  execute(input: unknown, context: { sessionID: string; agent: string; messageID: string; id: string }): Promise<{
    content?: string
    metadata?: Record<string, unknown>
  }>
}

export type V2PermissionRule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }

export interface V2Agent {
  description?: string
  mode: "subagent" | "primary" | "all"
  hidden: boolean
  system?: string
  permissions: V2PermissionRule[]
}

export interface V2AgentEditor {
  get(id: string): V2Agent | undefined
  update(id: string, update: (agent: V2Agent) => void): void
}

export interface V2PermissionEvaluation {
  readonly agent?: string
  readonly action: string
  effect: "allow" | "deny" | "ask"
  message?: string
}

// Compile-time check that the real v2 context fits the slice above.
const _contextFits = (ctx: PluginV2.Context): V2Context => ctx
void _contextFits

/**
 * v2 entry point (issue #54). opencode 1.19 may call `setup` as well as
 * `server` on the same package; once `server` has run, the 1.x entry does the
 * work and `setup` stays inert.
 *
 * On v2 the plugin works in headless mode: it replaces the `question` tool
 * and answers inside the call, the same as on 1.x. v2 turned the question
 * tool's events into forms, so the 1.x event path (reply to a pending
 * question, else leave it to a human) has no v2 counterpart here; without
 * headless the plugin only registers its agents and warns, after a grace
 * period, that it is inactive. The warning waits because on 1.19 the two
 * loaders run concurrently in no fixed order. The timer is unref'd so it
 * never keeps a process alive.
 */
export async function setup(ctx: unknown, graceMs: number = V2_GRACE_MS): Promise<void> {
  if (serverLoaded()) {
    log("debug", "v2 setup called alongside the 1.x server entry; 1.x path is active")
    return
  }
  const config = loadPluginConfig("v2")
  if (!config) return
  await activateV2(ctx as V2Context, config)
  if (!config.headless) {
    const timer = setTimeout(() => {
      if (serverLoaded()) return
      log("warn", V2_NOT_HEADLESS)
      console.warn(`[auto-question] ${V2_NOT_HEADLESS}`)
    }, graceMs)
    ;(timer as { unref?: () => void }).unref?.()
  }
}

/**
 * Wire the plugin into a v2 host. Each registration is independent: one that
 * fails is logged and the rest still run.
 */
export async function activateV2(ctx: V2Context, config: Config, deps: Partial<HandlerDeps> = {}): Promise<void> {
  const directory = ctx.location?.directory || process.cwd()
  const handler: HandlerDeps = {
    input: v1InputFromV2(ctx.session, directory),
    config,
    tracker: new AgentTracker(),
    settled: new Set<string>(),
    projectDir: directory,
    ...deps,
  }

  if (config.secondOpinion.enabled) {
    log("warn", "second_opinion is not available on opencode v2 yet; the tool is not registered")
  }

  let bundled: Record<string, AgentDefinition> = {}
  if (config.registerAgents) {
    try {
      bundled = loadBundledAgents()
    } catch (e) {
      // Not fatal: the plugin still answers for agents defined elsewhere.
      log("error", "bundled agents unreadable — not registering them", { error: String(e) })
    }
  }
  const internal = config.headless ? [config.contextGathering.agent, config.agentDecision.agent] : []
  if (Object.keys(bundled).length > 0 || internal.length > 0) {
    try {
      let result: ReturnType<typeof applyAgents> | undefined
      await ctx.agent.transform((editor) => {
        result = applyAgents(editor, bundled, internal)
      })
      log("info", "bundled agents (v2)", {
        added: result?.added ?? [],
        filledInUnderUserSettings: result?.filledIn ?? [],
        ...(config.headless ? { questionDenied: result?.denied ?? [] } : {}),
      })
    } catch (e) {
      log("error", "v2 agent registration failed", { error: String(e) })
    }
  }

  if (!config.headless) return

  try {
    const tool = v2QuestionTool(handler, directory)
    await ctx.tool.transform((editor) => {
      // Replaces the built-in question tool: answers in the call, no form.
      editor.remove(QUESTION_TOOL)
      editor.add(tool)
    })
    log("info", "headless: question tool registered (v2)")
  } catch (e) {
    log("error", "v2 question tool registration failed — questions go to the built-in tool", { error: String(e) })
    return
  }

  try {
    await ctx.permission.hook("evaluate", (event) => allowQuestionV2(event, config))
  } catch (e) {
    log("error", "v2 question permission hook failed", { error: String(e) })
  }
}

/**
 * Headless mode's permission rule on v2, the counterpart of the 1.x config
 * hook's `question: allow`: every agent may ask (human-gated ones too, so
 * they get HUMAN_GATE_UNANSWERED rather than a permission prompt that nobody
 * answers), and the plugin's own subagents never may. v2 doesn't run the hook
 * for an explicitly configured deny, so those stay denied.
 */
export function allowQuestionV2(event: V2PermissionEvaluation, config: Config): void {
  if (event.action !== QUESTION_TOOL) return
  if (isInternalAgent(event.agent, config)) {
    event.effect = "deny"
    event.message = `agent "${event.agent}" is internal to auto-question and may not ask questions`
    return
  }
  event.effect = "allow"
}

const LENIENT_QUESTION = {
  type: "object",
  properties: {
    question: { type: "string", description: "Complete question" },
    header: { description: "Very short label (max 30 chars)" },
    options: {
      description: "Available choices",
      anyOf: [
        {
          type: "array",
          items: {
            anyOf: [
              {
                type: "object",
                properties: {
                  label: { type: "string", description: "Display text (1-5 words, concise)" },
                  description: { type: "string", description: "Explanation of choice" },
                },
              },
              { type: "string" },
            ],
          },
        },
        { type: "string" },
      ],
    },
    multiple: { description: "Allow selecting multiple choices", anyOf: [{ type: "boolean" }, { type: "string" }] },
  },
  required: ["question"],
}

/**
 * The v2 tool's input schema. Unlike 1.19, v2 validates a call's input
 * against the schema before the tool runs, so the 1.x schema (every field
 * required, one shape each) would reject the malformed arguments
 * parseQuestionArgs repairs (see "Forgiving arguments" in the README). This
 * one describes the intended shape first and admits the repairable ones:
 * `questions` as a JSON string or a single object, string options or items,
 * a missing header, `multiple` as a string, and (with `questions` not
 * required) a lone question at the top level.
 */
export const V2_QUESTION_INPUT = {
  type: "object",
  properties: {
    questions: {
      description: "Questions to ask",
      anyOf: [{ type: "array", minItems: 1, items: { anyOf: [LENIENT_QUESTION, { type: "string" }] } }, { type: "string" }, LENIENT_QUESTION],
    },
  },
}

/** The headless `question` tool as a v2 tool definition; the same tool the 1.x `tool` hook registers. */
export function v2QuestionTool(deps: HandlerDeps, directory: string): V2Tool {
  const v1 = headlessQuestionTool(deps) as unknown as {
    description: string
    args: Record<string, unknown>
    execute(raw: unknown, ctx: ToolContext): Promise<{ output: string; metadata: Record<string, unknown> }>
  }
  return {
    name: QUESTION_TOOL,
    description: v1.description,
    // A direct tool the model calls itself, like the built-in one.
    options: { codemode: false },
    input: V2_QUESTION_INPUT,
    async execute(input, context) {
      const result = await v1.execute(input, {
        sessionID: context.sessionID,
        agent: context.agent,
        messageID: context.messageID,
        callID: context.id,
        directory,
      } as unknown as ToolContext)
      return { content: result.output, metadata: result.metadata }
    },
  }
}

/** A 1.x permission map (`tool: effect`, or `tool: { pattern: effect }`) as v2 rules. */
export function permissionRules(permission: AgentDefinition["permission"]): V2PermissionRule[] {
  const rules: V2PermissionRule[] = []
  const isEffect = (v: unknown): v is V2PermissionRule["effect"] => v === "allow" || v === "deny" || v === "ask"
  for (const [action, value] of Object.entries(permission ?? {})) {
    if (isEffect(value)) rules.push({ action, resource: "*", effect: value })
    else if (value !== null && typeof value === "object") {
      for (const [resource, effect] of Object.entries(value as Record<string, unknown>)) {
        if (isEffect(effect)) rules.push({ action, resource, effect })
      }
    }
  }
  return rules
}

/**
 * Register the bundled agents through a v2 agent transform, and deny
 * `question` to `internal` agents. A new agent gets the bundled definition.
 * An agent that already exists keeps what it has: the bundled description
 * and prompt fill in only what is missing, and a bundled permission rule is
 * added only for an action the agent has no rule for. Rules are appended, so
 * they win over the defaults' `*` rules. Runs inside the transform, so it
 * must stay synchronous.
 */
export function applyAgents(
  editor: V2AgentEditor,
  agents: Record<string, AgentDefinition>,
  internal: string[] = [],
): { added: string[]; filledIn: string[]; denied: string[] } {
  const added: string[] = []
  const filledIn: string[] = []
  const denied: string[] = []
  for (const [name, def] of Object.entries(agents)) {
    const existing = editor.get(name)
    editor.update(name, (agent) => {
      const rules = permissionRules(def.permission)
      if (!existing) {
        if (def.description !== undefined) agent.description = def.description
        if (def.mode === "subagent" || def.mode === "primary" || def.mode === "all") agent.mode = def.mode
        if (def.hidden !== undefined) agent.hidden = def.hidden
        agent.system = def.prompt
        agent.permissions = [...(agent.permissions ?? []), ...rules]
      } else {
        if (agent.description === undefined && def.description !== undefined) agent.description = def.description
        if (agent.system === undefined) agent.system = def.prompt
        const actions = new Set((agent.permissions ?? []).map((r) => r.action))
        agent.permissions = [...(agent.permissions ?? []), ...rules.filter((r) => !actions.has(r.action))]
      }
    })
    ;(existing ? filledIn : added).push(name)
  }
  const internalNames = new Set(internal.map((a) => a.toLowerCase()))
  for (const name of [...new Set([...Object.keys(agents), ...internal])]) {
    if (!internalNames.has(name.toLowerCase()) || !editor.get(name)) continue
    editor.update(name, (agent) => {
      agent.permissions = [...(agent.permissions ?? []), { action: QUESTION_TOOL, resource: "*", effect: "deny" }]
    })
    denied.push(name)
  }
  return { added, filledIn, denied }
}
