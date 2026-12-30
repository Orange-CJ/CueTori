import { withoutEventSources } from './config-source.mjs'

export function sanitizeChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = withoutEventSources(baseEnv)
  for (const key of Object.keys(env)) {
    if (/^((deepseek|llm|gemini|openai|anthropic)_api_key|bili_cookie|blc_token|vtuber_plugin_data_dir|vtuber_astra_(home|enabled|model|keywords))$/i.test(key)) delete env[key]
  }
  return env
}
