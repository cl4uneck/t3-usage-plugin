import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import * as api from '../core/projection.js'

const read = file => JSON.parse(readFileSync('docs/api/' + file + '.json', 'utf8'))
const spec = read('openapi')
const {tools} = read('mcp-tools')
const examples = read('examples')
const env = {environment:'local'}
const advice = examples.recommend_provider.arguments
const budget = examples.check_delegation_budget.arguments
const full = {
  scopes:['inventory:read', 'quota:read', 'advice:read', 'health:read', 'usage:read', 'agents:read', 'display:read'],
  allowedEnvironments:['local'], allowAccountNames:false, allowHistory:true, allowAgents:true,
  allowedRuns:['run1'], allowSnapshot:true
}
const fixture = api.buildContractFixture
const queries = {
  health:(snapshot, params, permissions) => api.queryHealth({...snapshot, environment:params.environment}, permissions),
  providers:api.queryProviders, accounts:api.queryAccounts, quotas:api.queryQuotas, resets:api.queryResets,
  forecast:api.queryForecast, usage:api.queryUsage, agents:api.queryAgents, recommendations:api.queryRecommendations,
  budget:api.queryBudget, snapshot:api.querySnapshot, events:api.queryEvents
}

// Validate the JSON Schema vocabulary used by the checked-in v1 contracts
// without introducing an SDK or requiring a separate Python environment.
function conforms(value, schema) {
  const check = part => conforms(value, part)
  if (schema.$ref) return check(spec.components.schemas[schema.$ref.split('/').at(-1)])
  if (schema.anyOf && !schema.anyOf.some(check)) return false
  if (schema.allOf && !schema.allOf.every(check)) return false
  if (schema.if && !check((check(schema.if) ? schema.then : schema.else) ?? {})) return false
  if ('const' in schema && value !== schema.const) return false
  if (schema.enum && !schema.enum.includes(value)) return false
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
  if (schema.type && schema.type !== type && !(schema.type === 'integer' && Number.isInteger(value))) return false
  if (type === 'object') return (schema.required ?? []).every(key => Object.hasOwn(value, key)) &&
    Object.entries(value).every(([key, item]) => Object.hasOwn(schema.properties ?? {}, key)
      ? conforms(item, schema.properties[key]) : schema.additionalProperties !== false)
  if (type === 'array') return !(value.length < schema.minItems || value.length > schema.maxItems) &&
    (!schema.items || value.every(item => conforms(item, schema.items)))
  if (type === 'number') return Number.isFinite(value) &&
    !(value < schema.minimum || value > schema.maximum || value <= schema.exclusiveMinimum)
  if (type === 'string') return !(value.length < schema.minLength || value.length > schema.maxLength) &&
    (!schema.pattern || new RegExp(schema.pattern).test(value)) &&
    (schema.format !== 'date-time' || (value.endsWith('Z') && Number.isFinite(Date.parse(value))))
  return type === 'null' || type === 'boolean'
}

function denied(result, status = 403) {
  assert.equal(result.ok, false)
  assert.equal(result.status, status)
  assert.equal(result.error.code, {400:'BAD_REQUEST', 403:'FORBIDDEN', 409:'CURSOR_EXPIRED'}[status])
  assert.ok(result.error.message)
  assert.ok(!('data' in result))
}

test('all twelve GET operations and nine tools use the same selectors and closed schemas', () => {
  const snapshot = fixture()
  const before = structuredClone(snapshot)
  assert.deepEqual(Object.keys(spec.paths).sort(), Object.keys(queries).map(name => '/' + name).sort())
  assert.equal(tools.length, 9)
  assert.deepEqual(api.listVisibleMcpTools(full).sort(), tools.map(tool => tool.name).sort())
  const exercised = []
  for (const [path, {get}] of Object.entries(spec.paths)) {
    const name = get.operationId
    assert.equal('/' + name, path)
    const tool = get['x-mcp-tool']
    const args = tool ? examples[tool].arguments : env
    const run = queries[name]
    const result = run(snapshot, args, full)
    assert.equal(result.ok, true, name)
    assert.equal(result.meta.schemaVersion, 1)
    assert.equal(result.meta.snapshotVersion, 'e1:42')
    assert.equal(result.meta.generatedAt, snapshot.generatedAt)
    assert.equal(typeof result.meta.partial, 'boolean')
    assert.ok(result.meta.freshness)
    const content = get.responses[200].content
    const event = content['text/event-stream']
    const wire = event ? result.data : api.toContractResponse(result)
    assert.ok(conforms(wire, event ? event['x-event-schema'] : content['application/json'].schema), name)
    const revoked = {...full, scopes:full.scopes.filter(scope => scope !== get['x-scope'])}
    denied(run(snapshot, args, revoked))
    denied(run(snapshot, args, {...full, allowedEnvironments:['remote']}))
    denied(run(snapshot, {...args, environment:'bad env'}, full), 400)
    if (name !== 'health') {
      denied(run(snapshot, {...args, extra:true}, full), 400)
      for (const field of get.parameters.filter(p => p.in === 'query' && p.required)) {
        const missing = {...args}
        delete missing[field.name]
        denied(run(snapshot, missing, full), 400)
      }
    }
    if (!tool) continue
    exercised.push(tool)
    const {inputSchema, outputSchema} = tools.find(t => t.name === tool)
    assert.ok(conforms(args, inputSchema), tool)
    const mcp = api.invokeMcpTool(tool, args, snapshot, full)
    assert.ok(conforms(api.toContractResponse(mcp), outputSchema), tool)
    assert.equal(JSON.stringify(result.data), JSON.stringify(mcp.data), tool)
    assert.deepEqual(result.meta, mcp.meta)
    denied(api.invokeMcpTool(tool, args, snapshot, revoked))
    denied(api.invokeMcpTool(tool, {...args, extra:1}, snapshot, full), 400)
  }
  assert.deepEqual(exercised.sort(), tools.map(tool => tool.name).sort())
  assert.deepEqual(snapshot, before)
})

test('the documented single-provider snapshot reproduces every structuredContent example', () => {
  const snapshot = fixture()
  snapshot.providers.pop()
  snapshot.accounts.pop()
  snapshot.usage.pop()
  snapshot.agents = []
  for (const [tool, example] of Object.entries(examples)) {
    const result = api.invokeMcpTool(tool, example.arguments, snapshot, full)
    assert.deepEqual(api.toContractResponse(result), example.structuredContent, tool)
  }
})

test('tool disclosure is checked again on invocation, including shared scopes and run binding', () => {
  const core = {scopes:['quota:read', 'advice:read'], allowedEnvironments:['local']}
  const names = ['get_provider_limits', 'get_reset_times', 'recommend_provider', 'check_delegation_budget']
  assert.deepEqual(api.listVisibleMcpTools(core), names)
  assert.deepEqual(api.listVisibleMcpTools({}), [])
  const snapshot = fixture()
  for (const tool of names) assert.ok(api.invokeMcpTool(tool, examples[tool].arguments, snapshot, core).ok)
  denied(api.invokeMcpTool('predict_quota_exhaustion', env, snapshot, core))
  denied(api.invokeMcpTool('get_provider_limits', env, snapshot, {...full, allowedTools:[]}))
  denied(api.queryQuotas(snapshot, env, {...full, allowedOperations:[]}))
  denied(api.querySnapshot(snapshot, env, {...full, allowSnapshot:false}))
  denied(api.queryEvents(snapshot, env, {...full, allowSnapshot:false}))
  for (const revoked of [{allowAgents:false}, {allowedRuns:[]}, {allowedRuns:undefined}]) {
    const profile = {...full, ...revoked}
    assert.ok(!api.listVisibleMcpTools(profile).includes('get_agent_usage'))
    denied(api.invokeMcpTool('get_agent_usage', {...env, run:'run1'}, snapshot, profile))
  }
  denied(api.queryAgents(snapshot, {...env, run:'run2'}, full))
  denied(api.queryUsage(snapshot, {...env, range:'24h'}, {...full, allowHistory:false}))
  denied(api.invokeMcpTool('not_a_tool', {}, snapshot, full), 400)
})

test('no cross-environment fallback, hidden account aggregates or unapproved names', () => {
  const snapshot = fixture()
  const both = {...full, allowedEnvironments:['local', 'remote']}
  denied(api.queryQuotas(snapshot, {environment:'remote'}, both))
  const names = {...full, allowAccountNames:true}
  snapshot.accounts[0].rawLogin = 'raw-private-value'
  assert.equal(api.queryAccounts(snapshot, env, names).data[0].account, 'Studio')
  assert.equal(api.queryAccounts(snapshot, env, full).data[0].account, 'a1')
  assert.deepEqual(api.queryQuotas(snapshot, {...env, account:'Studio'}, full).data, [])
  assert.doesNotMatch(JSON.stringify(api.querySnapshot(snapshot, env, names)), /Studio|Lab|raw-private-value/)
  snapshot.accounts[1].environment = 'remote'
  snapshot.accounts[0].hidden = true
  assert.deepEqual(api.queryAccounts(snapshot, env, both).data, [])
  assert.deepEqual(api.queryQuotas(snapshot, env, both).data, [])
  assert.deepEqual(api.queryUsage(snapshot, {...env, range:'24h'}, both).data, [])
  assert.deepEqual(api.queryRecommendations(snapshot, advice, both).data.reasons, ['no_candidates'])
})

test('group eligibility precedes period filtering and never ignores a zero or hidden week', () => {
  const snapshot = fixture()
  snapshot.accounts.pop()
  const params = {...env, provider:'p1', period:'session'}
  const session = api.queryQuotas(snapshot, params, full).data[0]
  assert.equal(session.remainingPercent, 100)
  assert.equal(session.eligible, false)
  assert.deepEqual(session.reasons, ['exhausted'])
  assert.equal(api.queryRecommendations(snapshot, {...advice, minRemainingPercent:0}, full).data.verdict, 'blocked')
  const group = snapshot.accounts[0].groups[0]
  group.windows[1].hidden = true
  for (const query of [api.queryQuotas, api.queryResets, api.queryForecast]) {
    const result = query(snapshot, env, full)
    assert.equal(result.meta.coverage, query === api.queryForecast ? 'unavailable' : 'partial')
    assert.ok(result.meta.reasons.includes('partial'))
    assert.doesNotMatch(JSON.stringify(result), /weekly|exhausted/)
  }
  assert.equal(api.queryBudget(snapshot, budget, full).data.verdict, 'unknown')
  assert.equal(api.queryBudget(snapshot, budget, full).data.minimumRemainingPercent, null)
  group.windows.pop()
  assert.equal(api.queryRecommendations(snapshot, advice, full).data.verdict, 'unknown')
  assert.equal(api.queryQuotas(snapshot, params, full).data[0].eligible, false)
})

test('history requires every source and parent totals exclude unapproved descendants', () => {
  const snapshot = fixture()
  snapshot.usage[0].sources.push({provider:'p2', account:'a2'})
  snapshot.accounts[1].hidden = true
  snapshot.agents[1].hidden = true
  const usage = api.queryUsage(snapshot, examples.get_usage_summary.arguments, full)
  assert.equal(usage.data.length, 1)
  assert.equal(usage.data[0].estimatedUsd, null)
  const agents = api.queryAgents(snapshot, examples.get_agent_usage.arguments, full)
  assert.deepEqual(agents.data, [{agent:'lead', parent:null, role:'lead', ownTokens:240,
    inclusiveTokens:null, attribution:'partial'}])
  assert.equal(agents.meta.coverage, 'partial')
})

test('display limits keep whole groups and events carry only the version signal', () => {
  const snapshot = fixture()
  const account = snapshot.accounts[0]
  const original = account.groups[0]
  account.groups = Array.from({length:51}, (_, i) => ({...original, group:'g' + i}))
  const result = api.querySnapshot(snapshot, env, full)
  assert.equal(result.meta.coverage, 'partial')
  assert.equal(result.data.quotas.length, 100)
  assert.equal(result.data.resets.length, 100)
  assert.equal(new Set(result.data.quotas.map(row => row.group)).size, 50)
  assert.ok(conforms(result.data, spec.components.schemas.Snapshot))
  snapshot.resync = true
  assert.deepEqual(api.queryEvents(snapshot, env, full).data, {epoch:'e1', sequence:42, kind:'resync'})
})

test('advice respects strict thresholds, policy, deadlines, units and missing data', () => {
  const snapshot = fixture()
  const recommend = (params = {}) => api.queryRecommendations(snapshot, {...advice, ...params}, full).data
  assert.equal(recommend().candidate.account, 'a2')
  assert.equal(recommend().minimumRemainingPercent, 60)
  const expected = recommend()
  snapshot.now += 5_000
  assert.deepEqual(api.invokeMcpTool('recommend_provider', advice, snapshot, full).data, expected)
  assert.equal(recommend({minRemainingPercent:60}).verdict, 'blocked')
  assert.equal(recommend({model:'gemini'}).verdict, 'blocked')
  const item = snapshot.accounts[1].groups[0].windows[0]
  item.validUntil = '2026-12-17T09:00:17Z'
  assert.equal(Date.parse(recommend().validUntil), Date.parse(item.validUntil))
  item.limit = null
  assert.equal(api.queryQuotas(snapshot, {...env, provider:'p2'}, full).data[0].remainingPercent, null)
  assert.equal(recommend().verdict, 'unknown')
  item.limit = 200
  snapshot.coverage = 'partial'
  assert.equal(recommend().verdict, 'unknown')
  snapshot.coverage = 'complete'
  snapshot.policy.routes[1].paid = true
  assert.equal(recommend({allowPaid:true}).verdict, 'blocked')
  snapshot.policy.allowPaid = true
  assert.equal(recommend({allowPaid:true}).verdict, 'eligible')
  snapshot.policy = null
  assert.deepEqual(recommend().reasons, ['policy_missing'])
})

test('stale, expired, disconnected and at-risk readings cannot yield a candidate', () => {
  for (const change of [
    (s, item) => { item.quality = 'stale' },
    (s, item) => { item.checkedAt = '2026-12-16T09:00:00Z' },
    (s, item) => { item.resetState = 'unconfirmed' },
    (s, item) => { item.validUntil = s.generatedAt },
    (s, item) => { item.resetsAt = s.generatedAt },
    (s, item) => { item.forecast.depletionAt = '2026-12-17T09:30:00Z' },
    s => { s.accounts[1].status = 'disabled' },
    s => { s.accounts[1].reenabledAt = s.generatedAt },
    s => { s.expiresAt = s.generatedAt }
  ]) {
    const snapshot = fixture()
    const item = snapshot.accounts[1].groups[0].windows[0]
    change(snapshot, item)
    const result = api.queryRecommendations(snapshot, advice, full)
    assert.equal(result.data.candidate, null)
    assert.equal(result.data.validUntil, null)
    assert.ok(api.queryQuotas(snapshot, env, full).data.every(row => !row.eligible))
    if (item.resetsAt === snapshot.generatedAt)
      assert.equal(api.queryResets(snapshot, {...env, provider:'p2'}, full).data[0].state, 'unconfirmed')
    if (snapshot.expiresAt === snapshot.generatedAt)
      assert.deepEqual(api.queryEvents(snapshot, env, full).data, {epoch:'e1', sequence:42, kind:'offline'})
  }
})

test('pagination is ordered, repeatable, and bound to permissions, filters, operation, expiry and version', () => {
  for (const [run, tool] of [[api.queryUsage, 'get_usage_summary'], [api.queryAgents, 'get_agent_usage']]) {
    const snapshot = fixture()
    const args = examples[tool].arguments
    const all = run(snapshot, args, full).data
    const first = run(snapshot, {...args, limit:1}, full)
    const cursor = first.meta.nextCursor
    assert.ok(cursor)
    assert.deepEqual(first, run(snapshot, {...args, limit:1}, full))
    const params = {...args, cursor}
    const next = run(snapshot, params, full)
    assert.deepEqual([...first.data, ...next.data], all)
    assert.equal(next.meta.nextCursor, null)
    assert.deepEqual(next, api.invokeMcpTool(tool, params, snapshot, full))
    denied(run(snapshot, params, {...full, allowAccountNames:true}), 409)
    denied(api.queryQuotas(snapshot, {...env, cursor}, full), 409)
    if (args.range) denied(run(snapshot, {...params, range:'7d'}, full), 409)
    denied(run({...snapshot, now:snapshot.now + 300_000}, params, full), 409)
    denied(run({...snapshot, sequence:43}, params, full), 409)
    assert.ok(args.range ? all[0].start < all[1].start : all[0].agent < all[1].agent)
  }
})

test('typed arguments reject duplicates, unknown fields and malformed values', () => {
  for (const params of [{limit:0}, {limit:101}, {limit:1.5}, {limit:'1'}, {cursor:'bogus'}, {period:'year'},
    {account:'a'.repeat(65)}, {provider:['p1','p2']}, {environment:''}, {status:'enabled'}])
    denied(api.queryQuotas(fixture(), {...env, ...params}, full), 400)
  for (const params of [{allowPaid:'false'}, {minRemainingPercent:NaN}, {minRemainingPercent:101}, {complexity:'max'}])
    denied(api.queryRecommendations(fixture(), {...advice, ...params}, full), 400)
})

test('alert and OBS projections share measured percentages without the display page limit', () => {
  const data = fixture()
  data.rows = [{instanceId:'injected', remaining:0}]
  const account = data.accounts[1]
  data.accounts = Array.from({length:105}, (_, i) => ({...account, account:'id' + i, instanceId:'instance' + i}))
  for (const flags of [{hidden:true}, {status:'missing'}, {status:'disabled'}, {environment:'other'}])
    data.accounts.push({...account, ...flags, account:'excluded'})
  const rows = api.projectAlertRows(data, {now:data.now})
  assert.equal(rows.length, 210)
  assert.ok(rows.every(row => row.live && row.instanceId.startsWith('instance')))
  assert.equal(rows.at(-2).remainingPercent, 60)
  const display = api.querySnapshot(data, env, full)
  assert.equal(display.data.quotas.length, 100)
  assert.equal(rows[0].quality, display.data.quotas[0].quality)
  const obs = api.projectObsSnapshot(data, {now:data.now})
  assert.equal(obs.data.accounts.length, 105)
  assert.equal(obs.data.quotas.length, 210)
  assert.doesNotMatch(JSON.stringify(obs), /injected|excluded|instance|Lab/)
  assert.deepEqual(api.projectObsSnapshot(data, {environment:'other'}).data.accounts, [])
  assert.ok(api.projectAlertRows(data, {now:data.now + 120_000}).every(row => !row.live && row.quality === 'stale'))
  assert.equal(api.projectObsSnapshot(data, {now:data.now + 120_000}).meta.freshness, 'stale')
  assert.deepEqual(api.projectAlertRows({rows:data.rows}), [])
  assert.deepEqual(api.projectAlertRows({...data, accounts:[{...account, groups:[null]}]}), [])
})

test('runtime MCP tools are an exact copy of the API contract', () => {
  assert.deepEqual(readFileSync('core/mcp-tools.json'), readFileSync('docs/api/mcp-tools.json'))
})
