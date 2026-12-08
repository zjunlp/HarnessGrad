"""Closed, nonsecret Pi model metadata shared across the method boundary."""
import json
import re


def model_options(improver):
    options = improver.get('model_options')
    if options is None:
        options = {}
    if not isinstance(options, dict) or set(options) - {
            'reasoning', 'contextWindow', 'maxTokens', 'thinkingLevelMap', 'compat'}:
        raise ValueError('unsupported Pi model_options field')
    for key in ('contextWindow', 'maxTokens'):
        if key in options and (type(options[key]) is not int or options[key] <= 0):
            raise ValueError('Pi ' + key + ' must be a positive integer')
    if 'reasoning' in options and type(options['reasoning']) is not bool:
        raise ValueError('Pi reasoning must be a boolean')
    levels = options.get('thinkingLevelMap', {})
    if (not isinstance(levels, dict) or set(levels) - {'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'}
            or any(value is not None and (not isinstance(value, str)
                or not re.fullmatch(r'[A-Za-z0-9_-]{1,32}', value)) for value in levels.values())):
        raise ValueError('invalid Pi thinkingLevelMap')
    compat = options.get('compat', {})
    if not isinstance(compat, dict) or set(compat) - {'thinkingFormat', 'maxTokensField', 'supportsReasoningEffort'}:
        raise ValueError('unsupported Pi compatibility field')
    if ('thinkingFormat' in compat and compat['thinkingFormat'] not in
            {'openai', 'deepseek', 'zai', 'qwen'}):
        raise ValueError('unsupported Pi thinkingFormat')
    if 'maxTokensField' in compat and compat['maxTokensField'] not in {'max_tokens', 'max_completion_tokens'}:
        raise ValueError('unsupported Pi maxTokensField')
    if 'supportsReasoningEffort' in compat and type(compat['supportsReasoningEffort']) is not bool:
        raise ValueError('Pi supportsReasoningEffort must be a boolean')
    return json.loads(json.dumps(options))
