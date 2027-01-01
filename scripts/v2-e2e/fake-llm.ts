/**
 * A scripted OpenAI-compatible chat-completions server for the v2
 * end-to-end check (run.ts). It plays two parts, told apart by model name:
 *
 * - `asker` (the session's model, served through an opencode provider): its
 *   first turn calls the `question` tool whenever that tool is offered, and
 *   answers "All done." once a tool result is in the conversation. Child
 *   sessions the plugin starts don't get the question tool, so they answer
 *   "All done." straight away.
 * - `decider-sure` / `decider-unsure` (the plugin's llm engine, called by the
 *   plugin directly): the JSON decision contract. `decider-unsure` is unsure
 *   until the prompt carries gathered context (pass 2).
 *
 * Streams when asked to (opencode streams; the plugin doesn't).
 */
import { createServer, type Server } from "node:http"

export interface FakeLlm {
  url: string
  /** Every request body, in order. */
  requests: Array<{ model: string; body: any }>
  close(): Promise<void>
}

export const QUESTION_ARGS = {
  questions: [
    {
      question: "Which database should the service use?",
      header: "Database",
      options: [
        { label: "SQLite", description: "One file, no server" },
        { label: "Postgres", description: "A database server" },
      ],
    },
  ],
}

function decision(body: any): { answers: string[][]; confidences: number[]; rationale: string } {
  const prompt = JSON.stringify(body.messages ?? [])
  if (body.model === "decider-unsure" && !prompt.includes("Additional context from knowledge sources")) {
    return { answers: [["SQLite"]], confidences: [0.3], rationale: "not sure without context" }
  }
  if (body.model === "decider-unsure") return { answers: [["Postgres"]], confidences: [0.9], rationale: "context says so" }
  return { answers: [["SQLite"]], confidences: [0.95], rationale: "simplest choice" }
}

function reply(body: any, questionArgs: unknown): { content: string | null; toolCalls?: any[] } {
  if (typeof body.model === "string" && body.model.startsWith("decider")) return { content: JSON.stringify(decision(body)) }
  const tools: any[] = body.tools ?? []
  const hasToolResult = (body.messages ?? []).some((m: any) => m.role === "tool")
  if (!hasToolResult && tools.some((t) => t?.function?.name === "question")) {
    return {
      content: null,
      toolCalls: [{ id: "call_q1", type: "function", function: { name: "question", arguments: JSON.stringify(questionArgs) } }],
    }
  }
  return { content: "All done." }
}

/** `questionArgs`: the asker's `question` call arguments. */
export async function startFakeLlm(questionArgs: unknown = QUESTION_ARGS): Promise<FakeLlm> {
  const requests: FakeLlm["requests"] = []
  const server: Server = createServer((req, res) => {
    let raw = ""
    req.on("data", (chunk) => (raw += chunk))
    req.on("end", () => {
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404).end()
        return
      }
      const body = JSON.parse(raw || "{}")
      requests.push({ model: String(body.model), body })
      const { content, toolCalls } = reply(body, questionArgs)
      const finish = toolCalls ? "tool_calls" : "stop"
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      const base = { id: `c${requests.length}`, created: 1, model: body.model }
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            ...base,
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }],
            usage,
          }),
        )
        return
      }
      const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) =>
        `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices, ...extra })}\n\n`
      const delta: Record<string, unknown> = { role: "assistant" }
      if (content) delta.content = content
      if (toolCalls) delta.tool_calls = toolCalls.map((t, index) => ({ index, ...t }))
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(chunk([{ index: 0, delta, finish_reason: null }]))
      res.write(chunk([{ index: 0, delta: {}, finish_reason: finish }]))
      res.write(chunk([], { usage }))
      res.end("data: [DONE]\n\n")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("fake LLM has no port")
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
