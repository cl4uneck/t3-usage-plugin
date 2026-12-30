"""Build the draft tools/list result from OpenAPI, or verify it without a server."""
import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / 'docs' / 'api'
CATALOG = ROOT / 'mcp-tools.json'
RUNTIME_CATALOG = ROOT.parents[1] / 'core' / 'mcp-tools.json'


def expand(value, spec):
    # The contract intentionally uses acyclic, local schema references.
    if isinstance(value, list):
        return [expand(item, spec) for item in value]
    if not isinstance(value, dict):
        return value
    if '$ref' in value:
        prefix = '#/components/schemas/'
        if len(value) != 1 or not value['$ref'].startswith(prefix):
            raise ValueError('Only standalone local schema references are supported')
        return expand(spec['components']['schemas'][value['$ref'][len(prefix):]], spec)
    return {key: expand(item, spec) for key, item in value.items()}


def catalog(spec):
    tools = []
    for route in spec['paths'].values():
        get = route['get']
        if 'x-mcp-tool' not in get:
            continue
        params = [p for p in get['parameters'] if p['in'] == 'query']
        result = get['responses']['200']['content']['application/json']['schema']
        tools.append({
            'name': get['x-mcp-tool'],
            'description': get['summary'],
            'inputSchema': {
                'type': 'object',
                'properties': {p['name']: expand(p['schema'], spec) for p in params},
                'required': [p['name'] for p in params if p.get('required')],
                'additionalProperties': False,
            },
            'outputSchema': expand(result, spec),
            'annotations': {'readOnlyHint': True, 'destructiveHint': False,
                            'idempotentHint': True, 'openWorldHint': False},
        })
    return {'tools': tools}


def verify(spec, expected):
    from jsonschema import Draft202012Validator as Schema, FormatChecker

    def check(ok, label):
        if not ok:
            raise ValueError(label)

    check(json.loads(CATALOG.read_text(encoding='utf8')) == expected, 'MCP catalog drift')
    check(not any('\u0400' <= ch <= '\u04ff' for ch in json.dumps(expected, ensure_ascii=False)),
          'Use English descriptions in the companion MCP catalog')
    check(RUNTIME_CATALOG.is_file() and RUNTIME_CATALOG.read_bytes() == CATALOG.read_bytes(),
          'core/mcp-tools.json must match docs/api/mcp-tools.json byte-for-byte')
    tools = {t['name']: t for t in expected['tools']}
    allowed = {
        'list_providers', 'list_available_accounts', 'get_provider_limits',
        'get_reset_times', 'predict_quota_exhaustion', 'get_usage_summary',
        'get_agent_usage', 'recommend_provider', 'check_delegation_budget',
    }
    check(set(tools) == allowed and len(tools) == len(expected['tools']), 'Check MCP allowlist')
    check(len(spec['paths']) == 12 and all(set(op) == {'get'} for op in spec['paths'].values()),
          'Unexpected HTTP surface')
    for path, route in spec['paths'].items():
        get = route['get']
        check(bool(get['x-scope']), 'Missing permission')
        if path not in ('/events', '/snapshot'):
            check(get.get('security') == [{'bearer': []}], 'Unexpected access: ' + path)
        else:
            check(get['x-scope'] == 'display:read' and 'x-mcp-tool' not in get, path)
    for schema in spec['components']['schemas'].values():
        Schema.check_schema(expand(schema, spec))
    for tool in tools.values():
        for field in ('inputSchema', 'outputSchema'):
            Schema.check_schema(tool[field])
    examples = json.loads((ROOT / 'examples.json').read_text(encoding='utf8'))
    check(set(examples) == set(tools), 'Need one example per tool')
    for name, example in examples.items():
        inp = Schema(tools[name]['inputSchema'])
        inp.validate(example['arguments'])
        check(not inp.is_valid({**example['arguments'], 'token': 'x'}), name)
        check(not inp.is_valid({}), name)
        out = Schema(tools[name]['outputSchema'], format_checker=FormatChecker())
        out.validate(example['structuredContent'])
        check(not out.is_valid({**example['structuredContent'], 'raw': {}}), name)
    quota = examples['get_provider_limits']['structuredContent']['data'][0]
    q = Schema(spec['components']['schemas']['Quota'])
    for bad in ({'remainingPercent': 101}, {'remaining': -1}, {'token': 'x'},
                {'limit': 90}, {'remaining': 101}, {'eligible': True, 'quality': 'stale'}):
        check(not q.is_valid({**quota, **bad}), str(bad))
    for item in examples['get_provider_limits']['structuredContent']['data']:
        if item['unit'] == 'percent':
            check(item['remaining'] == item['remainingPercent'], 'Inconsistent percent')
    decision = Schema(spec['components']['schemas']['Decision'], format_checker=FormatChecker())
    blocked = examples['check_delegation_budget']['structuredContent']['data']
    candidate = {k: quota[k] for k in ('provider', 'account', 'group')}
    good = dict(blocked, verdict='eligible', candidate=candidate, reasons=[],
                minimumRemainingPercent=60, validUntil='2026-12-17T09:01:00Z')
    decision.validate(good)
    for bad in (dict(good, candidate=None), dict(good, validUntil=None),
                dict(blocked, candidate=candidate), dict(good, verdict='unknown')):
        check(not decision.is_valid(bad), 'Inconsistent decision')
    print('Draft schemas OK: 12 GET operations, 9 tools, examples and negative cases')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--write', action='store_true', help='regenerate mcp-tools.json')
    args = parser.parse_args()
    spec = json.loads((ROOT / 'openapi.json').read_text(encoding='utf8'))
    expected = catalog(spec)
    if args.write:
        CATALOG.write_bytes((json.dumps(expected, ensure_ascii=False, indent=2) + '\n').encode())
        RUNTIME_CATALOG.write_bytes(CATALOG.read_bytes())
    else:
        verify(spec, expected)
