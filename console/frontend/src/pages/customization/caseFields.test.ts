import assert from 'node:assert/strict';
import { test } from 'node:test';
import { caseFields } from './caseFields.ts';

test('CSV preserves column order, quoted records, spaces and empty cells', () => {
  const text = '\uFEFFid,note,total\r\n001,"a,\r\n""b""",\r\n002, x ,2.00';
  assert.deepEqual([...caseFields(text, 'csv')!], [
    ['R1C1', '"id"'], ['R1C2', '"note"'], ['R1C3', '"total"'],
    ['R2["id"]', '"001"'], ['R2["note"]', '"a,\\n\\"b\\""'], ['R2["total"]', '""'],
    ['R3["id"]', '"002"'], ['R3["note"]', '" x "'], ['R3["total"]', '"2.00"'],
  ]);
  const byId = caseFields(text, 'csv', 'id');
  assert.equal(byId?.get('R["id"="002"]["note"]'), '" x "');
  assert.deepEqual(byId, caseFields('id,note,total\n002, x ,2.00\n001,"a,\n""b""",', 'csv', 'id'));
});

test('JSON paths preserve types, nested collections, escaped names and exact decimals', () => {
  const fields = caseFields('\uFEFF{"a.b":1e999,"a":{"b":9007199254740993},"x\\"y":[null,true,"1",{},[]]}', 'json');
  assert.deepEqual([...fields!], [
    ['$["a.b"]', '1e999'], ['$["a"]["b"]', '9007199254740993'],
    ['$["x\\"y"][0]', 'null'], ['$["x\\"y"][1]', 'true'], ['$["x\\"y"][2]', '"1"'],
    ['$["x\\"y"][3]', '{}'], ['$["x\\"y"][4]', '[]'],
  ]);
  const rows = caseFields('[{"id":1.0,"a":2},{"id":"1","a":"2"}]', 'json', 'id');
  assert.equal(rows?.get('$["id"=1]["a"]'), '2');
  assert.equal(rows?.get('$["id"="1"]["a"]'), '"2"');
  assert.equal(rows?.get('$["id"=1]["id"]'), '1.0');
});

test('invalid or ambiguous tables and large projections fall back to lines', () => {
  for (const text of ['', 'id,id\n1,2', 'a,b\n1', 'a\n"unfinished', 'a\n"b"c']) {
    assert.equal(caseFields(text, 'csv'), undefined);
  }
  for (const text of ['id\n1\n1', 'id\n  ', 'name\nx']) assert.equal(caseFields(text, 'csv', 'id'), undefined);
  for (const text of ['[{"id":1},{"id":1e0}]', '[{"id":false}]', '[{}]', '{}']) {
    assert.equal(caseFields(text, 'json', 'id'), undefined);
  }
  for (const text of ['{"x":1,"\\u0078":2}', '{', '['.repeat(33) + ']'.repeat(33), JSON.stringify(Array(4097).fill(0))]) {
    assert.equal(caseFields(text, 'json'), undefined);
  }
});
