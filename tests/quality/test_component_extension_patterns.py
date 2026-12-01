"""New and removed native extensions retain attribution without a disk scan."""
import pytest
from harnessgrad.core import components


def test_new_and_deleted_extension_paths_and_unknown_sources():
    declaration = {'context': ['AGENTS.md', 'skills/**'],
                   'tools': ['plugins/*.mjs', '.mcp.json'],
                   'unattributed': ['README.md']}
    assert components.attribute(
        ['skills/memory/SKILL.md', 'skills/nested/old/rule.md',
         'plugins/new.mjs', 'plugins/nested/unknown.mjs', 'README.md'], declaration
    ) == {'components': ['context', 'tools'],
          'unattributed': ['README.md', 'plugins/nested/unknown.mjs']}


@pytest.mark.parametrize(('path', 'rule', 'expected'), [
    ('runtime/agent.py', 'runtime/**', True),
    ('runtime/nested/agent.py', 'runtime/**', True),
    ('agent.py', '**/*.py', True),
    ('runtime/agent.py', '*.py', False),
    ('.codex/skills/memory/SKILL.md', '.codex/skills/**/SKILL.md', True),
    ('skills/SKILL.md', 'skills/**/SKILL.md', True),
    ('plugins/tool.js', 'plugins/*.[jm]s', True),
    ('agent.py.bak', 'agent.py', False),
])
def test_path_patterns_respect_directory_boundaries(path, rule, expected):
    assert components.matches_path(path, rule) is expected


def test_conflicting_glob_does_not_silently_hide_an_edit():
    with pytest.raises(components.ComponentDeclarationError, match='both'):
        components.attribute(['skills/a/SKILL.md'],
                             {'context': ['skills/**'], 'unattributed': ['skills/a/*']})


def test_unknown_paths_are_always_retained():
    assert components.attribute(['new-helper.py'], {'context': ['skills/**']}) == {
        'components': [], 'unattributed': ['new-helper.py']}
