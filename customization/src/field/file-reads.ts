import { randomBytes } from 'node:crypto'
import type { FileReads } from './types.ts'

type Files = { inputs: Record<string, unknown>; artifacts: Record<string, unknown> }

// The host assigns the slots. An extra fd keeps bookkeeping out of both
// output streams. The nonce distinguishes one frame from unrelated writes.
// This is an observation from the same interpreter, not a trusted attestation.
export function fileMonitor(records: Record<string, Files>) {
  const nonce = randomBytes(16)
  const keys = Object.entries(records).flatMap(([cite, record]) =>
    (['inputs', 'artifacts'] as const).flatMap(group =>
      Object.keys(record[group]).map(path => ({ cite, group, path }))))
  let reads: FileReads | undefined
  return {
    reference: JSON.stringify({ nonce: nonce.toString('hex'), records }),
    observation: {
      size: nonce.length + keys.length,
      receive(frame: Buffer) {
        if (!frame.subarray(0, nonce.length).equals(nonce)) return
        const flags = frame.subarray(nonce.length)
        if (flags.length !== keys.length || flags.some(f => f > 1)) return
        const rows: FileReads = Object.keys(records).map(cite => ({ cite, inputs: [], artifacts: [] }))
        const byCite = new Map(rows.map(row => [row.cite, row]))
        keys.forEach(({ cite, group, path }, i) => { if (flags[i]) byCite.get(cite)![group].push(path) })
        reads = rows
      },
    },
    reads: () => reads,
  }
}

// Only the two file maps are instrumented. Preserve ordinary bytes, strings,
// row dictionaries and iteration order. Native operations bypassing the
// overrides may go unobserved. Fetching a value does not prove it was used.
export const prepareRecords = `
import base64, json, os
from collections.abc import ItemsView, ValuesView

class Items(ItemsView):
    def __reversed__(self):
        for key in reversed(self._mapping):
            yield key, self._mapping[key]

class Values(ValuesView):
    def __reversed__(self):
        for key in reversed(self._mapping):
            yield self._mapping[key]

class Files(dict):
    _source = {}
    def __getitem__(self, key):
        value = dict.__getitem__(self, key)
        if not self._source:
            return value
        original = self._source.pop(key, None)
        if original is not None and value is original[1]:
            flags[original[0]] = 1
        return value
    def __iter__(self):
        # Keep dict(files) and {**files} on the mapping lookup path.
        return dict.__iter__(self)
    def __setitem__(self, key, value):
        dict.__setitem__(self, key, value)
        self._source.pop(key, None)
    def __delitem__(self, key):
        dict.__delitem__(self, key)
        self._source.pop(key, None)
    def clear(self):
        self._source.clear()
        dict.clear(self)
    def update(self, *args, **kwargs):
        replacements = dict(*args, **kwargs)
        for key in replacements:
            self._source.pop(key, None)
        dict.update(self, replacements)
    def __ior__(self, other):
        self.update(other)
        return self
    def get(self, key, default=None, /):
        return self[key] if key in self else default
    def items(self):
        return Items(self) if self._source else dict.items(self)
    def values(self):
        return Values(self) if self._source else dict.values(self)
    def setdefault(self, key, default=None, /):
        if key in self:
            return self[key]
        self[key] = default
        return default
    def pop(self, key, *args):
        if len(args) <= 1 and key in self:
            self[key]
        return super().pop(key, *args)
    def popitem(self):
        if self:
            self[next(reversed(self))]
        return super().popitem()

payload = json.loads(reference)
records = payload["records"]
flags = bytearray.fromhex(payload["nonce"])
for row in records.values():
    for group in ("inputs", "artifacts"):
        values = row[group]
        for name, data in values.items():
            if isinstance(data, dict):
                values[name] = base64.b64decode(data["base64"], validate=True)
        files = Files(values)
        files._source = {k: (len(flags)+i, v) for i, (k,v) in enumerate(values.items())}
        flags.extend(bytes(len(values)))
        row[group] = files
try:
    exec(compile(trial, "<recompute>", "exec"), {"__name__": "__main__", "records": records})
finally:
    try:
        os.write(3, flags)
    except OSError:
        pass
`
