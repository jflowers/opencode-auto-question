import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_CONFIG } from "./config"
import pluginModule from "./index"
import { runSubagentDetailed } from "./subagent"
import { createHarness, question, type Harness } from "./test-harness"
import {
  activateV2,
  allowQuestionV2,
  applyAgents,
  markServerLoaded,
  permissionRules,
  serverLoaded,
  setup,
  type V2Agent,
  type V2Context,
  type V2PermissionEvaluation,
  type V2Tool,
  V2_QUESTION_INPUT,
} from "./v2"
import { CHILD_SESSION_PERMISSIONS, toV1Entry, v1InputFromV2 } from "./v2-client"

const KEY = Symbol.for("opencode-auto-question.server-loaded")
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

function defaultAgent(): V2Agent {
  return { mode: "all", hidden: false, permissions: [{ action: "*", resource: "*", effect: "allow" }] }
}

interface FakeV2 {
  ctx: V2Context
  tools: V2Tool[]
  removedTools: string[]
  agents: Map<string, V2Agent>
  hooks: Array<(event: V2PermissionEvaluation) => void | Promise<void>>
  /** Session calls in order, e.g. "create child_1", "prompt child_1". */
  calls: string[]
  created: Array<{ id: string; parentID?: string; title?: string; permissions?: unknown }>
  prompts: Array<{ sessionID: string; text: string; agent?: string; model?: unknown }>
}

/**
 * A fake v2 plugin context. `messages` serves ctx.session.context for
 * existing sessions; a child session created by the plugin answers each
 * prompt with `childReply(agent)` from model fake/child.
 */
function fakeV2(opts: { messages?: Record<string, unknown[]>; childReply?: (agent: string | undefined) => string | null; agents?: Record<string, V2Agent> } = {}): FakeV2 {
  const f: FakeV2 = {
    ctx: undefined as unknown as V2Context,
    tools: [],
    removedTools: [],
    agents: new Map(Object.entries(opts.agents ?? { build: defaultAgent() })),
    hooks: [],
    calls: [],
    created: [],
    prompts: [],
  }
  const messages = new Map<string, unknown[]>(Object.entries(opts.messages ?? {}))
  const childAgent = new Map<string, string>()
  const childModel = new Map<string, unknown>()
  f.ctx = {
    location: { directory: "/proj" },
    session: {
      context: async ({ sessionID }) => messages.get(sessionID) ?? [],
      create: async (input) => {
        const id = `child_${f.created.length + 1}`
        f.created.push({ id, ...input })
        f.calls.push(`create ${id}`)
        messages.set(id, [])
        return { id }
      },
      switchAgent: async ({ sessionID, agent }) => {
        f.calls.push(`switchAgent ${sessionID} ${agent}`)
        childAgent.set(sessionID, agent)
      },
      switchModel: async ({ sessionID, model }) => {
        f.calls.push(`switchModel ${sessionID} ${model.providerID}/${model.id}`)
        childModel.set(sessionID, model)
      },
      prompt: async ({ sessionID, text }) => {
        f.calls.push(`prompt ${sessionID}`)
        f.prompts.push({ sessionID, text, agent: childAgent.get(sessionID), model: childModel.get(sessionID) })
        const reply = opts.childReply?.(childAgent.get(sessionID)) ?? null
        const list = messages.get(sessionID) ?? []
        list.push({ id: `u_${list.length}`, type: "user", text })
        if (reply !== null) {
          list.push({ id: `a_${list.length}`, type: "assistant", agent: childAgent.get(sessionID), model: { id: "child", providerID: "fake" }, content: [{ type: "reasoning", text: "hmm" }, { type: "text", text: reply }] })
        }
        list.push({ id: `i_${list.length}`, type: "idle", outcome: "succeeded" })
        messages.set(sessionID, list)
        return {}
      },
      wait: async ({ sessionID }) => {
        f.calls.push(`wait ${sessionID}`)
      },
      interrupt: async ({ sessionID }) => {
        f.calls.push(`interrupt ${sessionID}`)
        return {}
      },
      remove: async ({ sessionID }) => {
        f.calls.push(`remove ${sessionID}`)
      },
    },
    tool: {
      transform: async (cb) => {
        cb({ add: (t) => f.tools.push(t), remove: (id) => f.removedTools.push(id) })
        return {}
      },
    },
    agent: {
      transform: async (cb) => {
        cb({
          get: (id) => f.agents.get(id),
          update: (id, fn) => {
            const agent = f.agents.get(id) ?? defaultAgent()
            fn(agent)
            f.agents.set(id, agent)
          },
        })
        return {}
      },
    },
    permission: {
      hook: async (_name, cb) => {
        f.hooks.push(cb)
        return {}
      },
    },
  }
  return f
}

const toolCtx = (agent = "build", messageID = "msg_q") => ({ sessionID: "ses_1", agent, messageID, id: "call_1" })

describe("the package's default export", () => {
  test("is Plugin.define({ id, setup }) plus server(): 1.x calls server, v2 calls setup", () => {
    expect(pluginModule.id).toBe("auto-question")
    expect(pluginModule.setup).toBe(setup)
    expect(typeof pluginModule.server).toBe("function")
  })
})

describe("setup", () => {
  let dir: string
  let warn: ReturnType<typeof spyOn>
  const saved = { config: process.env.AUTO_QUESTION_CONFIG, headless: process.env.AUTO_QUESTION_HEADLESS }

  const useConfig = (config: Record<string, unknown>) => {
    const path = join(dir, "auto-question.jsonc")
    writeFileSync(path, JSON.stringify(config))
    process.env.AUTO_QUESTION_CONFIG = path
  }

  beforeEach(() => {
    delete (globalThis as Record<symbol, unknown>)[KEY]
    delete process.env.AUTO_QUESTION_HEADLESS
    dir = mkdtempSync(join(tmpdir(), "aq-v2-"))
    warn = spyOn(console, "warn").mockImplementation(() => {})
  })

  afterEach(() => {
    warn.mockRestore()
    delete (globalThis as Record<symbol, unknown>)[KEY]
    for (const [name, value] of [["AUTO_QUESTION_CONFIG", saved.config], ["AUTO_QUESTION_HEADLESS", saved.headless]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })

  test("stays inert when the 1.x server entry already ran", async () => {
    useConfig({ headless: true })
    const f = fakeV2()
    markServerLoaded()
    await setup(f.ctx, 5)
    await wait(20)
    expect(f.tools).toEqual([])
    expect(f.agents.size).toBe(1)
    expect(warn).not.toHaveBeenCalled()
  })

  test("headless: replaces the question tool, allows questions and registers the agents, without a warning", async () => {
    useConfig({ headless: true })
    const f = fakeV2()
    await setup(f.ctx, 5)
    await wait(20)
    expect(f.removedTools).toEqual(["question"])
    expect(f.tools.map((t) => t.name)).toEqual(["question"])
    expect(f.hooks).toHaveLength(1)
    expect([...f.agents.keys()].sort()).toEqual(["auto-question-ctx", "auto-question-decide", "autonomy", "build"])
    expect(warn).not.toHaveBeenCalled()
  })

  test("AUTO_QUESTION_HEADLESS turns headless on for v2 too", async () => {
    useConfig({})
    process.env.AUTO_QUESTION_HEADLESS = "1"
    const f = fakeV2()
    await setup(f.ctx, 5)
    expect(f.tools.map((t) => t.name)).toEqual(["question"])
  })

  test("not headless: registers the agents only, and warns that it is inactive", async () => {
    useConfig({})
    const f = fakeV2()
    await setup(f.ctx, 5)
    expect(serverLoaded()).toBe(false)
    await wait(20)
    expect(f.tools).toEqual([])
    expect(f.hooks).toEqual([])
    expect(f.agents.has("autonomy")).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain("headless mode only")
  })

  test("not headless: stays quiet when the 1.x server entry runs during the grace period", async () => {
    useConfig({})
    await setup(fakeV2().ctx, 20)
    markServerLoaded()
    await wait(40)
    expect(warn).not.toHaveBeenCalled()
  })

  test("enabled: false registers nothing", async () => {
    useConfig({ enabled: false, headless: true })
    const f = fakeV2()
    await setup(f.ctx, 5)
    await wait(20)
    expect(f.tools).toEqual([])
    expect(f.agents.size).toBe(1)
    expect(warn).not.toHaveBeenCalled()
  })

  test("a failing registration doesn't stop the others", async () => {
    useConfig({ headless: true })
    const f = fakeV2()
    const broken = { ...f.ctx, agent: { transform: async () => Promise.reject(new Error("no agents here")) } }
    await setup(broken, 5)
    expect(f.tools.map((t) => t.name)).toEqual(["question"])
    expect(f.hooks).toHaveLength(1)
  })
})

describe("the v2 question tool (headless)", () => {
  let h: Harness | undefined
  afterEach(() => h?.cleanup())

  const activate = async (h: Harness, f: FakeV2) => {
    await activateV2(f.ctx, { ...h.deps.config, headless: true }, { recordResult: h.deps.recordResult })
    const tool = f.tools.find((t) => t.name === "question")
    if (!tool) throw new Error("question tool not registered")
    return tool
  }

  test("answers inside the call, with the autoQuestion contract in the result metadata", async () => {
    h = createHarness({ engine: [{ answers: [["sqlite"]], confidences: [0.9] }] })
    const f = fakeV2()
    const tool = await activate(h, f)
    expect(tool.options).toEqual({ codemode: false })
    expect(tool.input).toBe(V2_QUESTION_INPUT)
    const result = await tool.execute({ questions: [question("Which DB?")] }, toolCtx())
    expect(result.content).toBe('User has answered your questions: "Which DB?"="sqlite". You can now continue with the user\'s answers in mind.')
    expect(result.metadata?.autoQuestion).toEqual({ v: 1, outcome: "answered", answered: 1, total: 1, humanGate: false, humanNeeded: false })
    expect(result.metadata?.answers).toEqual([["sqlite"]])
    expect(h.results).toHaveLength(1)
    expect(h.results[0]).toMatchObject({ source: "headless", sessionID: "ses_1", agent: "build", outcome: "answered" })
  })

  test("a human-gated agent gets HUMAN_GATE_UNANSWERED and humanNeeded, and no engine runs", async () => {
    h = createHarness({ engine: [{ answers: [["sqlite"]], confidences: [0.9] }], config: { humanGatedAgents: ["curator"] } })
    const tool = await activate(h, fakeV2())
    const result = await tool.execute({ questions: [question("Q?")] }, toolCtx("curator"))
    expect(result.metadata?.autoQuestion).toMatchObject({ outcome: "gated", humanGate: true, humanNeeded: true })
    expect(result.content).toContain("A human must decide")
    expect(h.engineRequests).toHaveLength(0)
  })

  test("reads the asking message from the v2 session as immediate context", async () => {
    h = createHarness({ engine: [{ answers: [["sqlite"]], confidences: [0.9] }], config: { immediateContext: true } })
    const f = fakeV2({
      messages: {
        ses_1: [
          { id: "msg_u", type: "user", text: "build it" },
          { id: "msg_q", type: "assistant", agent: "build", model: { id: "m", providerID: "p" }, content: [{ type: "text", text: "SQLite keeps it to one file." }, { type: "tool", id: "call_1", name: "question" }] },
        ],
      },
    })
    const tool = await activate(h, f)
    await tool.execute({ questions: [question("Q?")] }, toolCtx("build", "msg_q"))
    expect(JSON.stringify(h.engineRequests[0])).toContain("SQLite keeps it to one file.")
  })

  test("pass 2 gathers context in a v2 child session that may not ask", async () => {
    h = createHarness({
      engine: [
        { answers: [["sqlite"]], confidences: [0.3] },
        { answers: [["postgres"]], confidences: [0.8] },
      ],
    })
    const f = fakeV2({ childReply: () => "The team standardised on postgres." })
    const tool = await activate(h, f)
    const result = await tool.execute({ questions: [question("Q?")] }, toolCtx())
    expect(result.metadata?.autoQuestion).toMatchObject({ outcome: "answered" })
    expect(h.results[0]).toMatchObject({ answer: "postgres", pass: 2 })
    expect(f.created).toHaveLength(1)
    expect(f.created[0]).toMatchObject({ parentID: "ses_1", permissions: [...CHILD_SESSION_PERMISSIONS] })
    expect(f.prompts[0]?.agent).toBe(h.deps.config.contextGathering.agent)
    expect(JSON.stringify(h.engineRequests[1])).toContain("The team standardised on postgres.")
  })
})

describe("allowQuestionV2", () => {
  const config = structuredClone(DEFAULT_CONFIG)

  const evaluate = (action: string, agent: string | undefined, effect: V2PermissionEvaluation["effect"]) => {
    const event: V2PermissionEvaluation = { action, agent, effect }
    allowQuestionV2(event, config)
    return event
  }

  test("allows question for every agent, ask included", () => {
    expect(evaluate("question", "build", "ask").effect).toBe("allow")
    expect(evaluate("question", "curator", "allow").effect).toBe("allow")
    expect(evaluate("question", undefined, "ask").effect).toBe("allow")
  })

  test("denies the plugin's own subagents", () => {
    const event = evaluate("question", config.contextGathering.agent, "allow")
    expect(event.effect).toBe("deny")
    expect(event.message).toContain("internal to auto-question")
    expect(evaluate("question", config.agentDecision.agent.toUpperCase(), "ask").effect).toBe("deny")
  })

  test("leaves every other action alone", () => {
    expect(evaluate("shell", "build", "ask").effect).toBe("ask")
  })
})

describe("applyAgents", () => {
  const bundled = {
    reviewer: { description: "Reviews", mode: "subagent", hidden: true, permission: { question: "allow", edit: "deny" }, prompt: "Review things." },
  }

  const editor = (agents: Map<string, V2Agent>) => ({
    get: (id: string) => agents.get(id),
    update: (id: string, fn: (a: V2Agent) => void) => {
      const a = agents.get(id) ?? defaultAgent()
      fn(a)
      agents.set(id, a)
    },
  })

  test("adds a new agent from the bundled definition", () => {
    const agents = new Map<string, V2Agent>()
    expect(applyAgents(editor(agents), bundled)).toEqual({ added: ["reviewer"], filledIn: [], denied: [] })
    expect(agents.get("reviewer")).toEqual({
      description: "Reviews",
      mode: "subagent",
      hidden: true,
      system: "Review things.",
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "question", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
      ],
    })
  })

  test("an existing agent keeps its settings; the bundled definition fills in the rest", () => {
    const agents = new Map<string, V2Agent>([
      ["reviewer", { mode: "primary", hidden: false, system: "Mine.", permissions: [{ action: "edit", resource: "*", effect: "allow" }] }],
    ])
    expect(applyAgents(editor(agents), bundled)).toEqual({ added: [], filledIn: ["reviewer"], denied: [] })
    expect(agents.get("reviewer")).toEqual({
      description: "Reviews",
      mode: "primary",
      hidden: false,
      system: "Mine.",
      permissions: [
        { action: "edit", resource: "*", effect: "allow" },
        { action: "question", resource: "*", effect: "allow" },
      ],
    })
  })

  test("denies question to internal agents, last so it wins", () => {
    const agents = new Map<string, V2Agent>([["ctx", defaultAgent()]])
    expect(applyAgents(editor(agents), bundled, ["ctx", "missing"]).denied).toEqual(["ctx"])
    expect(agents.get("ctx")?.permissions.at(-1)).toEqual({ action: "question", resource: "*", effect: "deny" })
    expect(agents.has("missing")).toBe(false)
  })
})

describe("permissionRules", () => {
  test("maps 1.x permission entries to v2 rules and drops what v2 can't express", () => {
    expect(permissionRules({ question: "allow", bash: { "git *": "allow", "*": "ask" } as any, odd: true, bad: "maybe" })).toEqual([
      { action: "question", resource: "*", effect: "allow" },
      { action: "bash", resource: "git *", effect: "allow" },
      { action: "bash", resource: "*", effect: "ask" },
    ])
    expect(permissionRules(undefined)).toEqual([])
  })
})

describe("v1InputFromV2", () => {
  test("serves a v2 session's messages as v1 entries", async () => {
    const f = fakeV2({
      messages: {
        ses_1: [
          { id: "m1", type: "user", text: "hi" },
          { id: "m2", type: "assistant", agent: "build", model: { id: "gpt", providerID: "openai" }, content: [{ type: "text", text: "a" }, { type: "tool", id: "t" }, { type: "text", text: "b" }] },
          { id: "m3", type: "idle" },
        ],
      },
    })
    const input = v1InputFromV2(f.ctx.session, "/proj") as any
    const expected = [
      { info: { id: "m1", sessionID: "ses_1", role: "user" }, parts: [{ type: "text", text: "hi" }] },
      {
        info: { id: "m2", sessionID: "ses_1", role: "assistant", agent: "build", providerID: "openai", modelID: "gpt" },
        parts: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      },
    ]
    expect((await input.client.session.messages({ path: { id: "ses_1" } })).data).toEqual(expected)
    expect((await input.client._client.get({ url: "/session/ses_1/message" })).data).toEqual(expected)
    expect(input.directory).toBe("/proj")
  })

  test("runs a subagent in a v2 child session and removes it afterwards", async () => {
    const f = fakeV2({ childReply: (agent) => `reply from ${agent}` })
    const input = v1InputFromV2(f.ctx.session, "/proj")
    const result = await runSubagentDetailed(input, {
      parentSessionID: "ses_1",
      agent: "auto-question-ctx",
      model: "openrouter/some-model",
      prompt: "find facts",
      timeoutMs: 1000,
      title: "auto-question: context gathering",
      cleanupDelayMs: 1,
    })
    expect(result).toEqual({ text: "reply from auto-question-ctx", model: "fake/child" })
    expect(f.created[0]).toEqual({ id: "child_1", parentID: "ses_1", title: "auto-question: context gathering", permissions: [...CHILD_SESSION_PERMISSIONS] })
    expect(f.prompts[0]).toMatchObject({ sessionID: "child_1", text: "find facts" })
    await wait(20)
    expect(f.calls).toEqual([
      "create child_1",
      "switchAgent child_1 auto-question-ctx",
      "switchModel child_1 openrouter/some-model",
      "prompt child_1",
      "wait child_1",
      "remove child_1",
    ])
  })

  test("a subagent that times out is interrupted before it is removed", async () => {
    const f = fakeV2()
    f.ctx.session.wait = () => new Promise(() => {})
    const input = v1InputFromV2(f.ctx.session, "/proj")
    const result = await runSubagentDetailed(input, {
      parentSessionID: "ses_1",
      agent: "auto-question-ctx",
      prompt: "p",
      timeoutMs: 5,
      title: "t",
      cleanupDelayMs: 1,
    })
    expect(result).toBeNull()
    await wait(30)
    expect(f.calls.slice(-2)).toEqual(["interrupt child_1", "remove child_1"])
  })

  test("a session with no assistant reply gives no text", async () => {
    const f = fakeV2({ childReply: () => null })
    const result = await runSubagentDetailed(v1InputFromV2(f.ctx.session, "/proj"), {
      parentSessionID: "ses_1",
      agent: "a",
      prompt: "p",
      timeoutMs: 1000,
      title: "t",
      cleanupDelayMs: 1,
    })
    expect(result).toBeNull()
  })

  test("1.x-only endpoints throw rather than pretend", async () => {
    const input = v1InputFromV2(fakeV2().ctx.session, "/proj") as any
    await expect(input.client._client.post({ url: "/question/q1/reply", body: {} })).rejects.toThrow(/no v2 equivalent/)
    await expect(input.client._client.get({ url: "/session/ses_1" })).rejects.toThrow(/no v2 equivalent/)
  })
})

describe("toV1Entry", () => {
  test("drops message kinds without a v1 counterpart", () => {
    expect(toV1Entry("s", { id: "x", type: "system", text: "t" })).toBeNull()
    expect(toV1Entry("s", null)).toBeNull()
    expect(toV1Entry("s", { type: "user", text: "no id" })).toBeNull()
  })
})
