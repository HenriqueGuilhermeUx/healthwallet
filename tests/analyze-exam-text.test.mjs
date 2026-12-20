import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHandler } from '../netlify/functions/analyze-exam-text.mjs'

const env = {
  SUPABASE_URL: 'https://example.invalid',
  SUPABASE_ANON_KEY: 'fake-anon',
  OPENAI_API_KEY: 'fake-openai',
}
const examText = 'Marcador fictício: 2. Faixa fictícia: 1–3.'
const result = {
  summary: 'Exemplo sem dados de paciente.',
  items: [{ name: 'Marcador fictício', value: '2', reference: '1–3', status: 'normal', explanation: 'Dentro da faixa fictícia.' }],
  nextSteps: [],
}
const event = { httpMethod: 'POST', headers: { authorization: 'Bearer fake-session' }, body: JSON.stringify({ examText, examType: 'outro' }) }
const output = (value = result) => ({
  status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(value) }] }],
})
const response = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body })
const run = (replies = [], request = event, settings = env) => {
  const calls = []
  const handler = createHandler({ env: settings, fetcher: async (...args) => {
    calls.push(args)
    assert.ok(replies.length, 'unexpected network request')
    return replies.shift()
  } })
  return handler(request).then(res => ({ status: res.statusCode, headers: res.headers, body: JSON.parse(res.body), calls }))
}
const user = () => response(200, { id: 'fictional-user' })

test('authenticated pasted text produces validated output via Responses API', async () => {
  const r = await run([user(), response(200, output())])
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, result)
  assert.equal(r.headers['Cache-Control'], 'no-store')
  assert.equal(r.calls[0][0], 'https://example.invalid/auth/v1/user')
  assert.equal(r.calls[0][1].headers.Authorization, 'Bearer fake-session')
  assert.equal(r.calls[1][0], 'https://api.openai.com/v1/responses')
  const req = JSON.parse(r.calls[1][1].body)
  assert.deepEqual(JSON.parse(req.input), { examText, examType: 'outro' })
  assert.equal(req.store, false)
  assert.equal(req.model, 'gpt-6-luna')
  assert.equal(req.text.format.strict, true)
  assert.equal(r.calls[1][1].headers.Authorization, 'Bearer fake-openai')
  assert.ok(!r.calls[1][1].body.includes('fake-session'))
})

test('missing and invalid sessions never reach the model', async () => {
  const missing = await run([], { ...event, headers: {} })
  assert.equal(missing.status, 401)
  assert.equal(missing.calls.length, 0)
  const invalid = await run([response(403, {})])
  assert.equal(invalid.status, 401)
  assert.equal(invalid.calls.length, 1)
})

test('method, empty and oversized inputs fail without network', async () => {
  for (const request of [
    { ...event, httpMethod: 'GET' },
    { ...event, body: '{' },
    { ...event, body: JSON.stringify({ examText: ' ', examType: 'outro' }) },
    { ...event, body: JSON.stringify({ examText: 'x'.repeat(12001), examType: 'outro' }) },
    { ...event, body: JSON.stringify({ examText, examType: 'unknown' }) },
  ]) {
    const r = await run([], request)
    assert.ok([400, 405].includes(r.status))
    assert.equal(r.calls.length, 0)
  }
})

test('upstream limit, shutdown and malformed data never look like success', async () => {
  for (const [upstream, expected] of [
    [response(429, { error: { message: 'private upstream detail' } }), 503],
    [response(404, {}), 502],
    [response(200, { status: 'incomplete' }), 502],
    [response(200, { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'not JSON' }] }] }), 502],
    [response(200, output({ ...result, items: [{ ...result.items[0], value: null }] })), 502],
    [response(200, output({ ...result, items: [] })), 422],
  ]) {
    const r = await run([user(), upstream])
    assert.equal(r.status, expected)
    assert.ok(r.body.error)
    assert.ok(!JSON.stringify(r.body).includes('private upstream detail'))
    assert.equal(r.body.items, undefined)
  }
})

test('model is configurable and missing server credentials fail closed', async () => {
  const r = await run([user(), response(200, output())], event, { ...env, HEALTHWALLET_EXAM_MODEL: 'another-test-model' })
  assert.equal(JSON.parse(r.calls[1][1].body).model, 'another-test-model')
  const missing = await run([], event, {})
  assert.equal(missing.status, 503)
  assert.equal(missing.calls.length, 0)
})
