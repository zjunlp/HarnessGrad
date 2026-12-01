"""Check requested local deliverables in the task workspace."""
import json
from pathlib import Path


async def call(args, ctx):
    names = args.get('paths')
    if not isinstance(names, list) or not all(isinstance(name, str) for name in names):
        raise ValueError('paths must be a list of relative file paths')
    root = ctx.working_dir.resolve()
    result = {'present': [], 'missing': []}
    for name in names:
        path = Path(name)
        if path.is_absolute() or not path.parts or '..' in path.parts:
            raise ValueError('delivery paths must stay inside the task workspace')
        target = (root / path).resolve()
        if not target.is_relative_to(root):
            raise ValueError('delivery paths must stay inside the task workspace')
        result['present' if target.is_file() else 'missing'].append(name)
    return json.dumps(result, ensure_ascii=False)
