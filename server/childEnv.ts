export function sanitizeChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...baseEnv }
  for (const key of Object.keys(env)) {
    if (/^((deepseek|llm|gemini|openai|anthropic)_api_key|bili_cookie|vtuber_event_tokens|vtuber_plugin_data_dir|vtuber_astra_(home|enabled|model|keywords))$/i.test(key)) delete env[key]
  }
  return env
}
