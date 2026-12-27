// New API v1 provider. Only a local bridge key belongs in the channel.
export const meta = {
  apiVersion: 1,
  key: 'mp_workbuddy',
  name: 'WorkBuddy',
  icon: 'WorkBuddy.Color',
  author: { name: 'CelPlume' },
  version: '0.1.0',
  baseUrl: 'http://newapi-workbuddy:8787',
  models: ['auto'],
  relay: [
    { incoming_path: '/v1/models', upstream_path: '/v1/models' },
    { incoming_path: '/v1/chat/completions', upstream_path: '/v1/chat/completions' },
    {
      incoming_path: '/v1/responses',
      upstream_path: '/v1/chat/completions',
      converter: 'openai_responses_to_openai_chat_completions',
    },
    {
      incoming_path: '/v1/messages',
      upstream_path: '/v1/chat/completions',
      converter: 'anthropic_messages_to_openai_chat_completions',
    },
  ],
}
export function buildBalanceRequest(ctx) {
  return { path: '/quota', method: 'GET', headers: { Authorization: 'Bearer ' + ctx.apiKey } }
}
export function parseBalance(ctx, res) {
  if (res.status === 200) {
    try {
      const data = JSON.parse(res.body)
      if (data.unlimited === true) return { unlimited: true }
      if (Array.isArray(data.windows) && data.windows.length) return { windows: data.windows }
    } catch {}
  }
  return { error: 'WorkBuddy quota unavailable' }
}
