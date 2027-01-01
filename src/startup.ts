import { existsSync } from "node:fs"
import { configSources, HEADLESS_ENV, headlessFromEnv, loadConfig } from "./config"
import { resolveJevCarrier } from "./engines/jev"
import { log, setVerbose } from "./log"
import type { Config } from "./types"

/**
 * Load the config the way both plugin entries start: every source merged,
 * problems repaired and logged, verbose logging applied, and the loaded
 * settings logged. Returns null when the plugin should stay inert (config
 * unreadable, or `enabled: false`).
 */
export function loadPluginConfig(host: "v1" | "v2"): Config | null {
  let config: Config
  try {
    const sources = configSources()
    config = loadConfig(sources, (message) => log("error", "config problem — repaired", { message }))
    log("info", "config files", {
      loaded: sources.filter((s) => existsSync(s.path)).map((s) => s.path),
      missing: sources.filter((s) => !existsSync(s.path)).map((s) => s.path),
    })
  } catch (e) {
    log("error", "config load failed — plugin inert", { error: String(e) })
    return null
  }
  if (!config.enabled) {
    log("info", "auto-question disabled via config")
    return null
  }

  setVerbose(config.verbose)
  const jevCarrier = resolveJevCarrier(config)
  if (jevCarrier?.note) log("warn", "jev carrier note", { note: jevCarrier.note })
  log("info", "auto-question plugin loaded", {
    ...(host === "v2" ? { host: "opencode v2 plugin API" } : {}),
    agents: config.agents,
    engine: config.engine,
    jev: jevCarrier ? `${jevCarrier.carrier} (${jevCarrier.model})` : "unavailable",
    confidenceThreshold: config.confidenceThreshold,
    fallbackThreshold: config.fallbackThreshold,
    profiles: Object.keys(config.profiles),
    headless: config.headless ? `on (${headlessFromEnv() === undefined ? "config" : HEADLESS_ENV})` : "off",
  })
  return config
}
