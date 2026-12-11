"""Identify configured secrets and redact nested workflow diagnostics."""
from __future__ import annotations

from collections.abc import Mapping
import json
import re


_SECRET_NAME = re.compile(
    r'(?:^|_)(?:KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTHORIZATION|COOKIES?)(?:_|$)', re.I)


def _secret_pattern(*environments: Mapping[str, str]) -> re.Pattern[str] | None:
    spellings = set()
    for env in environments:
        for name, value in env.items():
            if value and _SECRET_NAME.search(name):
                spellings.add(value)
                spellings.update(json.dumps(value, ensure_ascii=mode)[1:-1] for mode in (True, False))
    if spellings:
        return re.compile('|'.join(re.escape(value) for value in sorted(spellings, key=lambda value: (-len(value), value))))
    return None


def _redact(value, pattern: re.Pattern[str]):
    if isinstance(value, str):
        return pattern.sub('<redacted>', value)
    if isinstance(value, dict):
        return {_redact(key, pattern): _redact(item, pattern) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_redact(item, pattern) for item in value]
    return value
