/**
 * End-to-end check on OpenCode v2 (issue #54): packs this package, installs
 * the tarball, loads it in the pinned v2 binary (scripts/v2-e2e/package.json)
 * and runs real `opencode run` sessions against a scripted model
 * (fake-llm.ts). Each scenario asks one question and checks the exported
 * session: the plugin's `question` tool answered inside the call, and the
 * tool part carries the `autoQuestion` metadata contract.
 *
 * Setup: npm ci --prefix scripts/v2-e2e   (or set OPENCODE_V2_BIN)
 * Run:   bun run test:v2
 */
import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { QUESTION_ARGS, startFakeLlm, type FakeLlm } from "./fake-llm"

const here = import.meta.dir
const root = join(here, "..", "..")
const pinned = JSON.parse(readFileSync(join(here, "package.json"), "utf8")).dependencies["@opencode/cli"] as string
const bin = process.env.OPENCODE_V2_BIN || join(here, "node_modules", ".bin", "opencode")
const QUESTION = QUESTION_ARGS.questions[0]!.question

const failures: string[] = []
function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) console.log(`  ok   ${name}`)
  else {
    console.log(`  FAIL ${name}${detail === undefined ? "" : `: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`)
    failures.push(name)
  }
}

if (!existsSync(bin)) {
  console.error(`v2-e2e: no opencode v2 binary at ${bin}; run \`npm ci --prefix scripts/v2-e2e\` or set OPENCODE_V2_BIN`)
  process.exit(1)
}
const version = execFileSync(bin, ["--version"], { encoding: "utf8" }).trim()
if (version !== `opencode v${pinned}`) {
  console.error(`v2-e2e: ${bin} is ${JSON.stringify(version)}, expected the pinned opencode v${pinned}`)
  process.exit(1)
}
console.log(`v2-e2e: ${version}`)

const work = mkdtempSync(join(tmpdir(), "aq-v2-e2e-"))

/** Pack the package and install the tarball, so the check loads what npm would ship. */
function installPackage(): string {
  const packOutput = execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", work], {
    cwd: root,
    encoding: "utf8",
  })
  const packed = JSON.parse(packOutput.slice(packOutput.search(/^\[/m))) as Array<{ filename: string }>
  const host = join(work, "plugin-host")
  mkdirSync(host)
  writeFileSync(join(host, "package.json"), JSON.stringify({ name: "plugin-host", private: true }))
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", join(work, packed[0]!.filename)], {
    cwd: host,
    stdio: "ignore",
  })
  return join(host, "node_modules", "opencode-auto-question")
}

interface Scenario {
  name: string
  /** auto-question.jsonc for the run. */
  config: Record<string, unknown>
  /** The asker's `question` arguments; the well-formed QUESTION_ARGS by default. */
  questionArgs?: unknown
  verify(s: RunResult): void
}

interface RunResult {
  /** The exported question tool part (messages[].content[] with name "question"). */
  part: any
  llm: FakeLlm
  results: any[]
  log: string
}

function run(cmd: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, cmd, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (c) => (stdout += c))
    child.stderr.on("data", (c) => (stderr += c))
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs)
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

async function runScenario(pluginDir: string, scenario: Scenario): Promise<void> {
  console.log(`\nscenario: ${scenario.name}`)
  const dir = join(work, scenario.name.replace(/\W+/g, "-"))
  const home = join(dir, "home")
  const project = join(dir, "project")
  const logDir = join(dir, "aq-log")
  mkdirSync(join(home, "config", "opencode"), { recursive: true })
  mkdirSync(project, { recursive: true })
  execFileSync("git", ["init", "-q"], { cwd: project })
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: project })

  const llm = await startFakeLlm(scenario.questionArgs)
  try {
    writeFileSync(
      join(home, "config", "opencode", "opencode.jsonc"),
      JSON.stringify(
        {
          plugins: [pluginDir],
          model: "fake/asker",
          providers: {
            fake: {
              name: "Fake",
              env: ["FAKE_API_KEY"],
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: llm.url },
              models: { asker: { name: "Asker" } },
            },
          },
        },
        null,
        2,
      ),
    )
    const aqConfig = join(dir, "auto-question.jsonc")
    writeFileSync(
      aqConfig,
      JSON.stringify({ headless: true, engine: "llm", immediateContext: true, verbose: true, ...scenario.config, llm: { baseUrl: llm.url, apiKey: "fake", model: "decider-sure", ...(scenario.config.llm as object) } }),
    )

    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const name of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "AUTO_QUESTION_HEADLESS", "AUTO_QUESTION_ESCALATION", "OPENROUTER_API_KEY", "OPENCODE_API_KEY"]) {
      delete env[name]
    }
    Object.assign(env, {
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_DATA_HOME: join(home, "data"),
      XDG_CACHE_HOME: join(home, "cache"),
      XDG_STATE_HOME: join(home, "state"),
      FAKE_API_KEY: "fake",
      AUTO_QUESTION_CONFIG: aqConfig,
      AUTO_QUESTION_LOG_DIR: logDir,
    })

    const ran = await run(["run", "--standalone", "--format", "json", "Pick a database for the service, then say done."], { cwd: project, env, timeoutMs: 180_000 })
    const sessionID = /"sessionID":"([^"]+)"/.exec(ran.stdout)?.[1]
    const readLog = () => (existsSync(join(logDir, "log.txt")) ? readFileSync(join(logDir, "log.txt"), "utf8") : "")
    if (ran.code !== 0 || !sessionID) {
      check("opencode run finished with a session", false, { code: ran.code, stdout: ran.stdout.slice(-2000), stderr: ran.stderr.slice(-2000), log: readLog().slice(-2000) })
      return
    }
    check("opencode run finished with a session", true)

    const exported = await run(["session", "export", "--standalone", sessionID], { cwd: project, env, timeoutMs: 60_000 })
    let session: any
    try {
      session = JSON.parse(exported.stdout)
    } catch {
      check("session export is JSON", false, { code: exported.code, stdout: exported.stdout.slice(0, 500), stderr: exported.stderr.slice(-1000) })
      return
    }
    const parts = (session.messages ?? []).flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))
    const part = parts.find((p: any) => p?.type === "tool" && p?.name === "question")
    check("the exported session has the question call", part !== undefined)
    if (!part) return
    check("the question call completed inside the tool call", part.state?.status === "completed", part.state?.status)

    const log = readLog()
    check("the plugin registered its question tool on v2", log.includes("headless: question tool registered (v2)"))
    check("the plugin logged no errors", !/\[error\]/.test(log), log.split("\n").filter((l) => l.includes("[error]")))
    const asker = llm.requests.filter((r) => r.model === "asker")
    const toolResultSent = asker.some((r) => JSON.stringify(r.body.messages ?? []).includes("auto-answered") || JSON.stringify(r.body.messages ?? []).includes(`\\"${QUESTION}\\"=`))
    check("the model got the answer back as the tool result", toolResultSent)
    const resultsPath = join(logDir, "results.jsonl")
    const results = existsSync(resultsPath)
      ? readFileSync(resultsPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
      : []
    scenario.verify({ part, llm, results, log })
  } finally {
    await llm.close()
  }
}

const text = (part: any): string => (Array.isArray(part.state?.content) ? part.state.content.map((c: any) => c.text ?? "").join("") : String(part.state?.content ?? ""))

const scenarios: Scenario[] = [
  {
    name: "answered in pass 1",
    config: {},
    verify({ part, llm, results }) {
      check("autoQuestion contract in the exported tool metadata", JSON.stringify(part.state.metadata?.autoQuestion) === JSON.stringify({ v: 1, outcome: "answered", answered: 1, total: 1, humanGate: false, humanNeeded: false }), part.state.metadata?.autoQuestion)
      check("answers metadata", JSON.stringify(part.state.metadata?.answers) === JSON.stringify([["SQLite"]]), part.state.metadata?.answers)
      check("the tool output is the built-in tool's wording", text(part).startsWith(`User has answered your questions: "${QUESTION}"="SQLite".`), text(part))
      check("the decision engine was asked", llm.requests.some((r) => r.model === "decider-sure"))
      check("a headless result record was written", results.length === 1 && results[0].source === "headless" && results[0].outcome === "answered" && results[0].pass === 1, results)
    },
  },
  {
    name: "pass 2 gathers context in a child session",
    config: { llm: { model: "decider-unsure" } },
    verify({ part, llm, results }) {
      check("answered after gathering context", part.state.metadata?.autoQuestion?.outcome === "answered" && text(part).includes('="Postgres"'), { meta: part.state.metadata?.autoQuestion, text: text(part) })
      check("the result record says pass 2", results[0]?.pass === 2 && results[0]?.answer === "Postgres", results)
      const ctxRun = llm.requests.find((r) => r.model === "asker" && JSON.stringify(r.body.messages ?? []).includes("research agent for an auto-question system"))
      check("the bundled context agent ran (registered through the v2 agent transform)", ctxRun !== undefined)
      check("the context agent was not offered the question tool", ctxRun !== undefined && !(ctxRun.body.tools ?? []).some((t: any) => t?.function?.name === "question"))
    },
  },
  {
    name: "malformed arguments are repaired",
    config: {},
    // questions as a JSON string, plain-string options, no header: v2
    // validates the input against the tool's schema before the tool runs.
    questionArgs: {
      questions: JSON.stringify([{ question: QUESTION, options: ["SQLite", "Postgres"] }]),
    },
    verify({ part }) {
      check("answered despite the malformed arguments", part.state.metadata?.autoQuestion?.outcome === "answered" && text(part).startsWith(`User has answered your questions: "${QUESTION}"="SQLite".`), { meta: part.state.metadata?.autoQuestion, text: text(part) })
    },
  },
  {
    name: "human-gated agent",
    config: { humanGatedAgents: ["build"] },
    verify({ part, llm }) {
      check("autoQuestion says a human is needed", part.state.metadata?.autoQuestion?.humanGate === true && part.state.metadata?.autoQuestion?.humanNeeded === true, part.state.metadata?.autoQuestion)
      check("the tool output hands the decision to a human", text(part).includes("A human must decide"), text(part))
      check("no decision engine ran", !llm.requests.some((r) => r.model.startsWith("decider")))
    },
  },
]

try {
  const pluginDir = installPackage()
  console.log(`v2-e2e: installed ${pluginDir}`)
  for (const scenario of scenarios) await runScenario(pluginDir, scenario)
} finally {
  if (failures.length === 0 || !process.env.V2_E2E_KEEP) rmSync(work, { recursive: true, force: true })
  else console.log(`\nkept ${work}`)
}

if (failures.length > 0) {
  console.error(`\nv2-e2e: ${failures.length} check(s) failed`)
  process.exit(1)
}
console.log("\nv2-e2e: ok")
