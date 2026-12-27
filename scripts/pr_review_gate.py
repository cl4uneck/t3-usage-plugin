"""Validate evidence format and privacy; maintainers must verify independence."""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

MARKERS = [bytes.fromhex(x).decode() for x in ('6c657631706573', '74332d75736167652d6d6f6e69746f722d646576')]
EMAIL = re.compile(r'[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,24}', re.I)
LOCAL = re.compile(r'(?:[a-z]:[\\/]{1,2}(?:(?:users|documents and settings|t3-usage-plugin|t3-usage-monitor|home|work|projects)[\\/]{1,2}|(?:users|t3-usage-plugin)\b)|/(?:Users|home)/[^\s/"\'<>]+)', re.I)
SENSITIVE = re.compile(r'^(?:permissions(?:/|$)|\.github/workflows/|install\.(?:mjs|sh|ps1)$|(?:patches|core|daemon|scripts)/|t3/usage-monitor\.json$)')


def privacy(text):
    problems = []
    if any(marker.lower() in text.lower() for marker in MARKERS):
        problems.append('private marker')
    if LOCAL.search(text):
        problems.append('local path')
    if any(not re.search(r'@(?:users\.noreply\.github\.com|example\.(?:com|org|net)|(?:[a-z0-9-]+\.)*(?:example|test|invalid)|localhost)$', m.group(), re.I) for m in EMAIL.finditer(text)):
        problems.append('email address')
    # localhost has no dotted TLD and is reserved for synthetic fixtures.
    return problems


def section(body, name):
    body = body.replace('\r\n', '\n').replace('\r', '\n')
    body = re.sub(r'<!--.*?-->', '', body, flags=re.S)
    match = re.search(r'^##\s*' + re.escape(name) + r'\s*\n(.*?)(?=^##\s|\Z)', body, re.I | re.M | re.S)
    return re.sub(r'<!--.*?-->', '', match.group(1), flags=re.S).strip() if match else ''


def substantive(value):
    value = re.sub(r'<!--.*?-->', '', value, flags=re.S).strip()
    return bool(value and not re.search(r'^(?:n/?a|none|todo|tbd|placeholder|[-_.\s]*|explain removed or weakened tests, if applicable\.)$', value, re.I))


def evaluate_pr(body, head_sha, pr_author, changed_files=None, removed_tests=False, changed_paths=None):
    """Return errors and sensitive paths; changed_files maps committed paths to text."""
    body = body.replace('\r\n', '\n').replace('\r', '\n')
    changed_files = changed_files or {}
    errors = []
    for title in ('Task ID', 'Outcome'):
        if not substantive(section(body, title)):
            errors.append(title + ' is required.')
    evidence = section(body, 'Verification evidence')
    exit_codes = re.findall(r'\bexit\s*(?:code)?\s*[:=]?\s*([+-]?\d+)\b', evidence, re.I)
    if not re.search(r'\b(?:npm|node|python(?:3)?|npx|git|pytest|bash)\b[^\r\n]*\bexit\s*(?:code)?\s*[:=]?\s*0\b', evidence, re.I) or not exit_codes or any(code != '0' for code in exit_codes):
        errors.append('Verification evidence requires a command with exit code 0 and no nonzero exit codes.')
    leak = section(body, 'Privacy/leak check')
    leak_stripped = re.sub(r'\b(?:no|zero|0)\s+leaks?\b|\bprivacy/leak\s+check\b|\bleak-free\b', '', leak, flags=re.I)
    leak_clean = re.search(r'\b(?:confirmed\s+(?:clean|passed|leak-free)|passed|clean|leak-free|(?:no|zero|0)\s+leaks?|no\s+sensitive|no\s+personal)\b', leak, re.I)
    leak_bad = re.search(r'\b(?:(?:not|no\s+longer|never|un)\s+(?:clean|confirmed|passed|checked|verified|leak-free)|failed|pending|todo|placeholder|not\s+(?:checked|run))\b|explicitly\s+confirm\s+that\s+the\s+privacy/leak\s+check', leak, re.I) or re.search(r'\bleaks?\b', leak_stripped, re.I)
    if not substantive(leak) or not leak_clean or leak_bad:
        errors.append('Privacy/leak check requires explicit confirmation.')
    review = section(body, 'Independent AI/Maintainer review')
    if not re.fullmatch(r'[0-9a-fA-F]{40}', head_sha) or not re.search(r'(?<![0-9a-f])' + re.escape(head_sha) + r'(?![0-9a-f])', review, re.I) or not re.search(r'https://[^\s<>]+', review):
        errors.append('Independent review requires an HTTPS reference and current full HEAD SHA.')
    reviewer = re.search(r'^[ \t]*(?:-[ \t]*)?(?:reviewer|reviewed by|reviewer identity(?:/model)?)[ \t]*:[ \t]*([^\r\n]+?)[ \t]*$', review, re.I | re.M)
    if not reviewer or not substantive(reviewer.group(1)) or re.search(r'\bself\b', reviewer.group(1), re.I) or (pr_author and re.search(r'(?<![\w-])@?' + re.escape(pr_author) + r'(?![\w-])', reviewer.group(1), re.I)):
        errors.append('Independent reviewer identity/model must not be the PR author or self.')
    if removed_tests:
        justification = section(body, 'Test justification')
        compact = re.sub(r'\s+', '', justification)
        words = re.findall(r'[A-Za-z0-9]+', justification.lower())
        if not substantive(justification) or len(compact) < 25 or len(set(words)) < 5 or re.search(r'\b(?:todo|placeholder|lorem ipsum)\b', justification, re.I):
            errors.append('Removed test lines require a substantive test justification.')
    sensitive = sorted(name for name in set(changed_files) | set(changed_paths or []) if SENSITIVE.search(name))
    for name, content in changed_files.items():
        for kind in set(privacy(name) + privacy(content)):
            errors.append(f'Privacy {kind} in changed file or path: {name}')
    return {'errors': errors, 'sensitivePathsTouched': sensitive, 'reviewCheckScope': 'evidence-format-and-privacy; maintainer approval required for independent verification', 'ok': not errors}


def git(*args):
    return subprocess.check_output(['git', *args])


def parse_name_status(data):
    entries = data.split(b'\0')
    paths, added_paths = [], []
    index = 0
    while index < len(entries) and entries[index]:
        status = entries[index].decode('ascii'); index += 1
        count = 2 if status[0] in 'RC' else 1
        if status[0] not in 'AMDTRC' or index + count > len(entries):
            raise ValueError('Unexpected diff status')
        names = [os.fsdecode(value) for value in entries[index:index + count]]; index += count
        paths.extend(names)
        if status[0] in 'ARC':
            added_paths.append(names[-1])
    return paths, added_paths


def main():
    event = json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_text(encoding='utf8'))
    pr = event['pull_request']
    base, head = os.environ['BASE_SHA'], os.environ['HEAD_SHA']
    if not all(re.fullmatch(r'[0-9a-fA-F]{40}', sha) for sha in (base, head)):
        raise ValueError('BASE_SHA and HEAD_SHA must be full commit hashes')
    diff = base + '...' + head
    paths, added_paths = parse_name_status(git('diff', '--name-status', '-z', diff))
    added = git('diff', '--no-ext-diff', '--unified=0', diff).decode('utf8', errors='replace')
    content = '\n'.join(line[1:] for line in added.splitlines() if line.startswith('+') and not line.startswith('+++ '))
    files = {'<added lines>': content, **{name: '' for name in added_paths}}
    test_diff = git('diff', '--no-ext-diff', '--unified=0', diff, '--', 'tests/').decode('utf8', errors='replace')
    result = evaluate_pr(pr.get('body') or '', head, pr.get('user', {}).get('login', ''), files, bool(re.search(r'^-(?!-)', test_diff, re.M)), paths)
    print(json.dumps(result, indent=2))
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as exc:
        print('PR gate error: ' + str(exc), file=sys.stderr)
        sys.exit(1)
