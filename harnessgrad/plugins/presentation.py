"""Extract short, plain-text plugin details from already loaded package files."""
from __future__ import annotations

import re

from . import library, manifest

LIMITS = {'description': 1000, 'usage': 2400}
_README_NAMES = ('readme.md', 'readme.markdown', 'readme.rst', 'readme.txt', 'readme')
_HEADING = re.compile(r'^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$')
_USAGE = re.compile(r'(?:usage(?: examples?)?|how to use(?: this (?:plugin|skill))?|'
                    r'when to use(?: this (?:plugin|skill))?|quick[ -]?start(?: guide)?|getting started|'
                    r'用法|使用(?:方法|说明)?|快速开始)', re.IGNORECASE)
_FENCE = re.compile(r'^\s{0,3}(`{3,}|~{3,})')
_IMAGE = re.compile(r'!\[[^\]]*\]\([^)]*\)')
_LINK = re.compile(r'\[([^\]]+)\]\([^)]*\)')


def _prose(line):
    if line.lstrip().startswith(('[![', '<')):
        return ''
    return _LINK.sub(r'\1', _IMAGE.sub('', line)).replace('**', '').replace('`', '').strip()


def _excerpt(lines, kind):
    if kind == 'description':
        text = ' '.join(' '.join(lines).split())
    else:
        text = '\n'.join(line.rstrip() for line in lines).strip()
    limit = LIMITS[kind]
    return text if len(text) <= limit else text[:limit - 1].rstrip() + '…'


def _sections(lines):
    intro, usage = [], []
    intro_done, usage_level, fence = False, None, None
    for line in lines:
        if match := _FENCE.match(line):
            marker = match[1]
            if fence is None:
                fence = marker
            elif marker.startswith(fence) and not line[match.end():].strip():
                fence = None
            continue
        if fence is not None:
            if usage_level is not None:
                usage.append(line)
            continue
        if heading := _HEADING.fullmatch(line):
            level = len(heading[1])
            if usage_level is not None and level <= usage_level:
                break
            if usage_level is None and _USAGE.fullmatch(heading[2]):
                usage_level = level
            intro_done = intro_done or bool(intro) or usage_level is not None
            continue
        line = _prose(line)
        if usage_level is not None:
            usage.append(line)
        elif not intro_done:
            if line and line not in {'---', '***'}:
                intro.append(line)
            elif intro:
                intro_done = True
    return _excerpt(intro, 'description'), _excerpt(usage, 'usage')


def extract(files, components):
    """Pick a package description and a documented usage excerpt, when present."""
    description = ''
    if manifest.MANIFEST in files:
        document = manifest.decode(files[manifest.MANIFEST][0])
        if isinstance(document, dict) and isinstance(document.get('description'), str):
            description = _excerpt([_prose(document['description'])], 'description')

    readmes = {name.lower(): content for name, (content, _) in files.items()
               if name.lower() in _README_NAMES}
    readme = next((readmes[name] for name in _README_NAMES if name in readmes), b'')
    intro, usage = _sections(readme.decode('utf-8-sig', errors='replace').splitlines())

    skills = [part for part in components if part['kind'] == 'skill']
    if len(skills) == 1:
        directory = skills[0]['path']
        path = 'SKILL.md' if directory == '.' else f'{directory}/SKILL.md'
        _, skill_description, body = library._skill_metadata(files[path][0], include_body=True)
        description = description or _excerpt(map(_prose, skill_description.splitlines()), 'description')
        if not usage:
            _, usage = _sections(body)

    return {key: value for key, value in {'description': description or intro, 'usage': usage}.items() if value}


def index(value):
    """Validate optional display data independently of the package receipt."""
    if not isinstance(value, dict) or value.keys() - LIMITS.keys():
        return None
    if any(not isinstance(text, str) or not text.strip() or len(text) > LIMITS[key]
           for key, text in value.items()):
        return None
    return value
