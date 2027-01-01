import type { Plugin } from "@opencode-ai/plugin"
import { log } from "./log"

type PluginInput = Parameters<Plugin>[0]

/**
 * The slice of the v2 plugin context's `session` domain the facade uses.
 * `Plugin.Context["session"]` from @opencode/plugin satisfies it; tests fake it.
 */
export interface V2SessionApi {
  context(input: { sessionID: string }): Promise<readonly unknown[]>
  create(input: {
    parentID?: string
    title?: string
    permissions?: ReadonlyArray<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>
  }): Promise<{ id: string }>
  switchAgent(input: { sessionID: string; agent: string }): Promise<void>
  switchModel(input: { sessionID: string; model: { id: string; providerID: string } }): Promise<void>
  prompt(input: { sessionID: string; text: string }): Promise<unknown>
  wait(input: { sessionID: string }): Promise<void>
  interrupt(input: { sessionID: string }): Promise<unknown>
  remove(input: { sessionID: string }): Promise<void>
}

/** A v1 session message entry, as `GET /session/{id}/message` returns it: only the fields the plugin reads. */
export interface V1Entry {
  info: { id: string; sessionID: string; role: "user" | "assistant"; agent?: string; providerID?: string; modelID?: string }
  parts: Array<{ type: "text"; text: string }>
}

/**
 * A v2 session message as a v1 entry: user and assistant messages keep their
 * id, agent, model and text; every other message kind (tool-only content,
 * system, idle, compaction, ...) is dropped.
 */
export function toV1Entry(sessionID: string, message: unknown): V1Entry | null {
  const m = message as {
    id?: unknown
    type?: unknown
    text?: unknown
    agent?: unknown
    model?: { id?: unknown; providerID?: unknown }
    content?: Array<{ type?: unknown; text?: unknown }>
  } | null
  if (!m || typeof m.id !== "string") return null
  if (m.type === "user") {
    return {
      info: { id: m.id, sessionID, role: "user" },
      parts: typeof m.text === "string" ? [{ type: "text", text: m.text }] : [],
    }
  }
  if (m.type !== "assistant") return null
  const info: V1Entry["info"] = { id: m.id, sessionID, role: "assistant" }
  if (typeof m.agent === "string") info.agent = m.agent
  if (typeof m.model?.providerID === "string" && typeof m.model.id === "string") {
    info.providerID = m.model.providerID
    info.modelID = m.model.id
  }
  const parts = (Array.isArray(m.content) ? m.content : []).flatMap((c) =>
    c?.type === "text" && typeof c.text === "string" ? [{ type: "text" as const, text: c.text }] : [],
  )
  return { info, parts }
}

/** The session's messages as v1 entries, oldest first. */
async function entries(session: V2SessionApi, sessionID: string): Promise<V1Entry[]> {
  const messages = await session.context({ sessionID })
  return messages.flatMap((m) => toV1Entry(sessionID, m) ?? [])
}

/** The session ID in `/session/{id}` or `/session/{id}/{action}`, and the action. */
function parseSessionUrl(url: string): { id: string; action: string | null } | null {
  const match = /^\/session\/([^/]+)(?:\/([^/]+))?$/.exec(url)
  return match ? { id: decodeURIComponent(match[1]!), action: match[2] ?? null } : null
}

/**
 * Permissions for every child session the plugin starts on v2: its subagents
 * must never ask (v1 sends `tools: { question: false }` with the message).
 */
export const CHILD_SESSION_PERMISSIONS = [{ action: "question", resource: "*", effect: "deny" }] as const

/**
 * A v1 `PluginInput` backed by the v2 context, so the decision code that
 * headless mode runs (immediate context, the asker's model, context
 * gathering, the guidance agent) works on v2 unchanged. It covers exactly the
 * v1 calls that code makes:
 *
 * - `client.session.messages({ path: { id } })` and `GET /session/{id}/message`:
 *   `ctx.session.context`, as v1 entries.
 * - `POST /session` (a subagent's child session): `ctx.session.create`, with
 *   the question tool denied.
 * - `POST /session/{id}/message` (run the subagent and wait for its reply):
 *   switch the agent and model, `prompt`, `wait`, then the last assistant
 *   message's text and model.
 * - `POST /session/{id}/abort`: `interrupt`. `DELETE /session/{id}`: `remove`.
 *
 * Anything else (the question reply endpoints, session summaries) belongs to
 * the 1.x event path, which v2 doesn't run, and throws.
 */
export function v1InputFromV2(session: V2SessionApi, directory: string): PluginInput {
  const unsupported = (method: string, url: string) => {
    throw new Error(`auto-question v2: ${method} ${url} has no v2 equivalent here`)
  }

  const get = async ({ url }: { url: string }) => {
    const target = parseSessionUrl(url)
    if (target?.action === "message") return { data: await entries(session, target.id) }
    return unsupported("GET", url)
  }

  const post = async ({ url, body }: { url: string; body?: any }) => {
    if (url === "/session") {
      const created = await session.create({
        ...(typeof body?.parentID === "string" ? { parentID: body.parentID } : {}),
        ...(typeof body?.title === "string" ? { title: body.title } : {}),
        permissions: [...CHILD_SESSION_PERMISSIONS],
      })
      return { data: { id: created.id } }
    }
    const target = parseSessionUrl(url)
    if (target?.action === "message") return { data: await runMessage(session, target.id, body) }
    if (target?.action === "abort") {
      await session.interrupt({ sessionID: target.id })
      return { data: true }
    }
    return unsupported("POST", url)
  }

  const del = async ({ url }: { url: string }) => {
    const target = parseSessionUrl(url)
    if (target && target.action === null) {
      await session.remove({ sessionID: target.id })
      return { data: true }
    }
    return unsupported("DELETE", url)
  }

  const client = {
    session: {
      messages: async ({ path }: { path: { id: string } }) => ({ data: await entries(session, path.id) }),
    },
    _client: { get, post, delete: del },
  }
  return { client, directory, worktree: directory } as unknown as PluginInput
}

/**
 * Run one subagent message the way v1's synchronous message endpoint does:
 * returns `{ info, parts }` of the reply, or null when the session produced
 * no assistant message.
 */
async function runMessage(
  session: V2SessionApi,
  sessionID: string,
  body: { agent?: unknown; model?: { providerID?: unknown; modelID?: unknown }; parts?: Array<{ type?: unknown; text?: unknown }> } | undefined,
): Promise<{ info: V1Entry["info"]; parts: V1Entry["parts"] } | null> {
  if (typeof body?.agent === "string" && body.agent) await session.switchAgent({ sessionID, agent: body.agent })
  const model = body?.model
  if (typeof model?.providerID === "string" && typeof model.modelID === "string") {
    await session.switchModel({ sessionID, model: { providerID: model.providerID, id: model.modelID } })
  }
  const text = (body?.parts ?? [])
    .flatMap((p) => (p?.type === "text" && typeof p.text === "string" ? [p.text] : []))
    .join("\n\n")
  await session.prompt({ sessionID, text })
  await session.wait({ sessionID })
  const reply = (await entries(session, sessionID)).findLast((e) => e.info.role === "assistant")
  if (!reply) {
    log("debug", "v2 subagent session ended without an assistant message", { sessionID })
    return null
  }
  return reply
}
