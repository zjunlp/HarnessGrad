"""Model-independent neighbor retrieval. Similarity proposes reviews, never deletions."""
from __future__ import annotations

from collections import Counter, defaultdict
import heapq
import json
import math
import operator
import os
from pathlib import Path
import re
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, HTTPRedirectHandler, build_opener

from .contracts import digest, encode, number, positive_int, read_json, text
from .store import atomic


def configuration(raw):
    if not isinstance(raw, dict) or set(raw) - {'lexical_top_k', 'semantic_top_k', 'review_batch_size', 'embedding'}:
        raise ValueError('invalid retrieval configuration')
    result = {'lexical_top_k': 10, 'semantic_top_k': 10, 'review_batch_size': 20, **raw}
    for key in ('lexical_top_k', 'semantic_top_k', 'review_batch_size'):
        positive_int(result[key], key)
    if 'embedding' in result:
        cfg = result['embedding']
        required = {'backend', 'base_url', 'model', 'revision', 'api_key_env', 'timeout_s', 'batch_size'}
        if not isinstance(cfg, dict) or not required <= set(cfg) or set(cfg) - required - {'dimensions'}:
            raise ValueError('embedding needs backend, endpoint, model/revision, credential env, timeout and batch size')
        if cfg['backend'] != 'openai_compatible':
            raise ValueError('unsupported embedding backend')
        for key in ('model', 'revision', 'api_key_env', 'base_url'):
            text(cfg[key], key)
        if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', cfg['api_key_env']):
            raise ValueError('embedding api_key_env must name an environment variable')
        url = urlsplit(cfg['base_url'])
        if (url.username or url.password or url.query or url.fragment or not url.hostname
                or any(ord(c) < 32 or ord(c) == 127 for c in cfg['base_url'])
                or (url.scheme != 'https' and not (url.scheme == 'http' and url.hostname in ('localhost', '127.0.0.1', '::1')))):
            raise ValueError('embedding endpoint needs HTTPS (or loopback HTTP), with no credentials/query')
        number(cfg['timeout_s'], 'embedding timeout', minimum=.001)
        positive_int(cfg['batch_size'], 'embedding batch_size')
        if 'dimensions' in cfg:
            positive_int(cfg['dimensions'], 'embedding dimensions')
    return result


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def openai_embeddings(texts, config, *, env):
    secret = env.get(config['api_key_env'])
    if not secret:
        raise ValueError('embedding credential environment variable is unset')
    body = {'model': config['model'], 'input': texts, 'encoding_format': 'float'}
    if 'dimensions' in config:
        body['dimensions'] = config['dimensions']
    request = Request(config['base_url'].rstrip('/') + '/embeddings', data=encode(body).encode(),
                      headers={'Content-Type': 'application/json', 'Authorization': 'Bearer ' + secret})
    try:
        deadline = time.monotonic() + config['timeout_s']
        with build_opener(NoRedirect).open(request, timeout=config['timeout_s']) as response:
            chunks, total = [], 0
            limit = 8 * 1024 * 1024
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError
                socket = getattr(getattr(getattr(response, 'fp', None), 'raw', None), '_sock', None)
                if socket is not None:
                    socket.settimeout(remaining)
                chunk = response.read1(min(65536, limit + 1 - total))
                if not chunk:
                    break
                total += len(chunk)
                if total > limit:
                    raise ValueError('oversized embedding response')
                chunks.append(chunk)
            result = json.loads(b''.join(chunks))
            if time.monotonic() >= deadline:
                raise TimeoutError
    except HTTPError as exc:
        raise RuntimeError(f'embedding endpoint returned HTTP {exc.code}') from None
    except (URLError, TimeoutError, ValueError, OSError):
        raise RuntimeError('embedding request failed; provider body omitted') from None
    items = result.get('data') if isinstance(result, dict) else None
    if (not isinstance(items, list) or len(items) != len(texts)
            or any(not isinstance(item, dict) or type(item.get('index')) is not int for item in items)
            or sorted(item['index'] for item in items) != list(range(len(texts)))):
        raise ValueError('embedding response has incomplete or duplicate indices')
    return [item.get('embedding') for item in sorted(items, key=lambda item: item['index'])]


def valid_vectors(vectors, count, dimensions=None):
    if not isinstance(vectors, list) or len(vectors) != count:
        raise ValueError('embedding response count mismatch')
    width = dimensions
    for vector in vectors:
        if (not isinstance(vector, list) or not vector
                or any(type(v) not in (int, float) or not math.isfinite(v) for v in vector)):
            raise ValueError('embedding vectors must be finite nonempty numeric lists')
        width = width or len(vector)
        norm = math.hypot(*vector)
        if len(vector) != width or not math.isfinite(norm) or norm == 0:
            raise ValueError('embedding dimensions or norms are invalid')
    return width


def embeddings(texts, config, *, root, env=None, embed=None):
    env = os.environ if env is None else env
    embed = openai_embeddings if embed is None else embed
    vectors, width = [], config.get('dimensions')
    for start in range(0, len(texts), config['batch_size']):
        batch = texts[start:start + config['batch_size']]
        binding = digest({'config': config, 'texts': batch, 'preprocessing': 'literal_turns_v1'})
        path = Path(root) / 'embeddings' / (binding + '.json')
        if path.exists():
            saved = read_json(path)
            if saved['binding'] != binding or saved['sha256'] != digest(saved['vectors']):
                raise ValueError('embedding cache identity changed')
            values = saved['vectors']
        else:
            values = embed(batch, config, env=env)
            valid_vectors(values, len(batch), width)
            atomic(path, {'binding': binding, 'vectors': values, 'sha256': digest(values)})
        width = valid_vectors(values, len(batch), width)
        for vector in values:
            norm = math.hypot(*vector)
            vectors.append([v / norm for v in vector])
    return vectors, width


def question_text(row):
    # Preserve numbers, punctuation, case, negation and dialogue boundaries.
    return encode([turn['prompt'] for turn in row['turns']])


def candidates(rows, config, *, root, env=None, embed=None):
    config = configuration(config)
    texts = [question_text(row) for row in rows]
    terms = [Counter(value[i:i + 3] for i in range(max(1, len(value) - 2))) for value in texts]
    df = Counter(term for counts in terms for term in counts)
    index = defaultdict(list)
    for i, counts in enumerate(terms):
        weights = {term: (1 + math.log(count)) * (1 + math.log((1 + len(rows)) / (1 + df[term])))
                   for term, count in counts.items()}
        norm = math.sqrt(sum(value * value for value in weights.values()))
        for term, value in weights.items():
            index[term].append((i, value / norm))
        terms[i] = {term: value / norm for term, value in weights.items()}
    pairs = {}

    def add(i, j, method, score):
        key = tuple(sorted((i, j)))
        pairs.setdefault(key, {})[method] = score

    for i, weights in enumerate(terms):
        scores = defaultdict(float)
        for term, weight in weights.items():
            for j, other in index[term]:
                if j != i:
                    scores[j] += weight * other
        for j in heapq.nlargest(config['lexical_top_k'], scores, key=lambda j: (scores[j], -j)):
            add(i, j, 'lexical', scores[j])
    width = None
    if 'embedding' in config:
        vectors, width = embeddings(texts, config['embedding'], root=root, env=env, embed=embed)
        neighbors = [[] for _ in rows]
        k = config['semantic_top_k']
        for i, left in enumerate(vectors):
            for j in range(i + 1, len(vectors)):
                score = sum(map(operator.mul, left, vectors[j]))
                for a, b in ((i, j), (j, i)):
                    item = (score, -b)
                    if len(neighbors[a]) < k:
                        heapq.heappush(neighbors[a], item)
                    else:
                        heapq.heappushpop(neighbors[a], item)
        for i, items in enumerate(neighbors):
            for score, negative_j in items:
                add(i, -negative_j, 'semantic', score)
    # Exact matches must be checked even when top-k is saturated by other neighbors.
    exact = defaultdict(list)
    for i, value in enumerate(texts):
        exact[value].append(i)
    for group in exact.values():
        for i in group[1:]:
            add(group[0], i, 'exact', 1.0)
    return {'pairs': [{'left': i, 'right': j, 'scores': scores} for (i, j), scores in sorted(pairs.items())],
            'metadata': {'config': config, 'dimensions': width, 'questions': len(rows),
                         'candidate_pairs': len(pairs), 'semantic_enabled': 'embedding' in config,
                         'preprocessing': 'literal_turns_v1'}}
