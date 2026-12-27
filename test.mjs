import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { meta, buildBalanceRequest, parseBalance } from './plugin.js'

const dir = mkdtempSync(join(tmpdir(), 'newapi-workbuddy-test-'))
for (const k of [
  'USERPROFILE',
  'HOME',
  'STATE_DIR',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
])
  process.env[k] = dir
test.after(() => rmSync(dir, { recursive: true, force: true }))
const { plugin, chatModels, formatQuota, channelKey, store, provider } = await import(
  './provider.mjs'
)
const { bridge } = await import('./server.mjs')
const model = 'auto'
const body = { model, messages: [{ role: 'user', content: 'hello' }] }
const key = randomBytes(32).toString('hex')
const headers = { authorization: 'Bearer ' + key }
const json = (obj) => 'data: ' + JSON.stringify(obj) + '\r\n\r\n'
const frame = (delta, finish_reason = null) =>
  json({ choices: [{ index: 0, delta, finish_reason }] })
const end = json({ usage: { total_tokens: 9 } }) + 'data: [DONE]\r\n\r\n'
const answer = frame({ reasoning_content: 'think' }) + frame({ content: '你好' }, 'stop') + end
function stream(s) {
  const bytes = Buffer.from(s)
  return new Response(
    new ReadableStream({
      start(c) {
        for (let i = 0; i < bytes.length; i += 2) c.enqueue(bytes.subarray(i, i + 2))
        c.close()
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

async function fixture(t, chat = async () => stream(answer)) {
  const server = bridge(
    { models: async () => [{ id: model }], chat, quota: async () => ({ unlimited: true }) },
    key,
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const url = 'http://127.0.0.1:' + server.address().port
  return {
    get: (path, h = headers) => fetch(url + path, { headers: h }),
    post: (data = body) =>
      fetch(url + '/v1/chat/completions', { headers, method: 'POST', body: JSON.stringify(data) }),
  }
}

test('pinned Magpie provider and regional model list without network', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => {
    throw Error('offline')
  })
  const { hooks, spec } = await plugin()
  assert.equal(hooks.auth.provider, 'workbuddy')
  assert.equal(hooks.auth.methods[0].type, 'oauth')
  assert.ok(!hooks.auth.methods[0].prompts?.length)
  for (const name of ['usage', 'loader', 'refresh'])
    assert.equal(typeof hooks.auth[name], 'function')
  const models = chatModels(await hooks.provider.models(spec, {}))
  assert.ok(models.some((m) => m.id === model && m.owned_by === 'workbuddy'))
  assert.ok(models.every((m) => !m.id.includes('tts')))
  assert.equal(globalThis.fetch.mock.callCount(), 0)
})
test('v1 plugin metadata, provider icon and conversion routes', () => {
  assert.equal(meta.key, 'mp_workbuddy')
  assert.equal(meta.icon, 'WorkBuddy.Color')
  assert.match(readFileSync(new URL('icon.svg', import.meta.url), 'utf8'), /<svg/)
  assert.deepEqual(meta.models, [model])
  assert.equal(meta.relay.length, 4)
  assert.equal(meta.relay.filter((x) => x.converter).length, 2)
  assert.equal(buildBalanceRequest({ apiKey: key }).headers.Authorization, headers.authorization)
})
test('quota units, reset time and unavailable counters', () => {
  const quota = formatQuota({
    windows: [
      { name: 'Daily', amount: 12, limit: 40, unit: 'credits', resetsAt: '2025-01-01T00:00:00Z' },
      { used: 7 },
      { used: null },
      { used: 101 },
    ],
  })
  assert.deepEqual(quota.windows, [
    { name: 'Daily', used: 12, limit: 40, unit: 'credits', resetAt: 1735689600 },
    { name: 'Quota', used: 7, limit: 100, unit: '%' },
  ])
  assert.deepEqual(parseBalance({}, { status: 200, body: JSON.stringify(quota) }), quota)
  assert.ok(parseBalance({}, { status: 500, body: '{}' }).error)
})
test('state isolation and persistent random channel key', async () => {
  assert.equal(channelKey(true), channelKey())
  assert.throws(() => store({ type: 'oauth', source: 'desktop', access: 'fake' }))
  store({ type: 'oauth', access: 'test-only' })
  assert.equal(typeof (await provider()).chat, 'function')
})
test('protected catalog, quota and route restrictions', async (t) => {
  const { get, post } = await fixture(t)
  assert.equal((await get('/health', {})).status, 200)
  assert.equal((await get('/v1/models', {})).status, 401)
  assert.equal((await get('/quota', { authorization: 'Bearer ' + '0'.repeat(64) })).status, 401)
  assert.deepEqual(await (await get('/quota')).json(), { unlimited: true })
  assert.deepEqual(await (await get('/v1/models')).json(), {
    object: 'list',
    data: [{ id: model }],
  })
  assert.equal((await get('/admin')).status, 404)
  assert.equal((await post({ ...body, n: 2 })).status, 400)
  assert.equal((await post({ ...body, model: 'unknown' })).status, 404)
})
test('fragmented UTF-8 and OpenAI usage in both output modes', async (t) => {
  const { post } = await fixture(t)
  const result = await (await post()).json()
  assert.equal(result.choices[0].message.content, '你好')
  assert.equal(result.choices[0].message.reasoning_content, 'think')
  assert.equal(result.usage.total_tokens, 9)
  assert.equal(await (await post({ ...body, stream: true })).text(), answer)
})
test('fragmented function arguments', async (t) => {
  const s =
    frame({
      tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{"x":' } }],
    }) +
    frame({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, 'tool_calls') +
    end
  const { post } = await fixture(t, async () => stream(s))
  const choice = (await (await post()).json()).choices[0]
  assert.equal(choice.finish_reason, 'tool_calls')
  assert.equal(choice.message.tool_calls[0].function.arguments, '{"x":1}')
})
test('upstream status without raw error body, incomplete streams', async (t) => {
  let count = 0
  const { post } = await fixture(t, async () =>
    count++
      ? stream(frame({ content: 'partial' }))
      : new Response('private upstream error', { status: 429, headers: { 'retry-after': '7' } }),
  )
  const response = await post()
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('retry-after'), '7')
  assert.doesNotMatch(await response.text(), /private/)
  assert.equal((await post()).status, 502)
})
test('single active request and disconnect propagation', async (t) => {
  const started = Promise.withResolvers()
  const ended = Promise.withResolvers()
  const { post, get } = await fixture(t, async (_, signal) => {
    signal.addEventListener('abort', () => ended.resolve())
    started.resolve()
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(Buffer.from(': start\n\n'))
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  })
  const first = post({ ...body, stream: true })
  await started.promise
  assert.equal((await get('/v1/models')).status, 429)
  await (await first).body.cancel()
  await ended.promise
})
