import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { link, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { extractSource } from '../src/research-extract.ts'

const sandbox =
  process.env.HG_CODEX_BIN || process.env.HG_BWRAP_BIN ? false : 'Set HG_CODEX_BIN or HG_BWRAP_BIN'

async function fixture(t: TestContext, data: string | Buffer, mediaType: string) {
  const dir = await mkdtemp(join(tmpdir(), 'hg-extract-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const raw = join(dir, 'private-source')
  const text = join(dir, 'private-destination')
  await writeFile(raw, data)
  return { raw, text, mediaType, signal: t.signal }
}

function setEnv(t: TestContext, key: string, value: string) {
  const previous = process.env[key]
  process.env[key] = value
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
}

test('UTF-8 text survives chunk boundaries, declared encodings are converted, originals stay intact', async (t) => {
  const csv = 'A,B\r\n' + '甲乙丙,4\r\n'.repeat(12000)
  const input = await fixture(t, csv, 'text/csv; charset=utf-8')
  assert.deepEqual(await extractSource(input), {})
  assert.equal(await readFile(input.text, 'utf8'), csv)
  assert.equal((await stat(input.text)).nlink, 1)
  assert.equal((await stat(input.text)).mode & 0o077, 0)
  const bytes = Buffer.from('café', 'latin1')
  const latin = await fixture(t, bytes, 'text/plain; charset=iso-8859-1')
  await extractSource(latin)
  assert.equal(await readFile(latin.text, 'utf8'), 'café')
  assert.deepEqual(await readFile(latin.raw), bytes)
})

test('binary, invalid encoding, cancellation and configured output limits leave no partial file', async (t) => {
  for (const data of [Buffer.from([0xff, 0x90]), Buffer.from('hello\x00world')]) {
    const bad = await fixture(t, data, 'text/plain')
    await assert.rejects(extractSource(bad), /提取/)
    assert.ok(!existsSync(bad.text))
  }
  const input = await fixture(t, '甲乙丙', 'text/plain')
  await assert.rejects(extractSource({ ...input, signal: AbortSignal.abort() }), { name: 'AbortError' })
  setEnv(t, 'HG_CUSTOMIZATION_DOWNLOAD_BYTES', '8')
  await assert.rejects(extractSource(input), /提取/)
  assert.ok(!existsSync(input.text))
})

test('no existing output, symbolic link or multiply linked input is accepted', async (t) => {
  const input = await fixture(t, '{}', 'application/json')
  await writeFile(input.text, 'existing')
  await assert.rejects(extractSource(input))
  assert.equal(await readFile(input.text, 'utf8'), 'existing')
  const raw = input.raw + '-link'
  const text = input.text + '-other'
  await symlink(input.raw, raw)
  await assert.rejects(extractSource({ ...input, raw, text }))
  await link(input.raw, raw + '-hard')
  await assert.rejects(extractSource({ ...input, text }))
  assert.ok(!existsSync(text))
})

test(
  'offline HTML extraction decodes entities, preserves body and ignores embedded resources',
  { skip: sandbox },
  async (t) => {
    const input = await fixture(
      t,
      `
    <head><title>Tides &amp; 数据</title><style>private-css</style></head>
    <body><script src="file:///etc/passwd">private-js</script>
      <p>Gauge <em>reading</em> &lt; 2m</p><p>上海</p>
      <div hidden>private-div</div><iframe>private-iframe</iframe><noscript>private-block</noscript>
    </body>`,
      'text/html',
    )
    assert.deepEqual(await extractSource(input), { title: 'Tides & 数据' })
    const text = await readFile(input.text, 'utf8')
    assert.match(text, /Gauge reading < 2m\s+上海/)
    assert.doesNotMatch(text, /private-|Tides|passwd/)
    setEnv(t, 'HG_BWRAP_BIN', '/missing/private-install/bwrap')
    const missing = { ...input, text: input.text + '-missing' }
    await assert.rejects(
      extractSource(missing),
      (error) => error instanceof Error && !/private/.test(error.message),
    )
    assert.ok(!existsSync(missing.text))
  },
)

test('cancellation during HTML extraction cleans up the partial output', { skip: sandbox }, async (t) => {
  const input = await fixture(t, '<p>tide</p>'.repeat(100000), 'text/html')
  const controller = new AbortController()
  const pending = extractSource({ ...input, signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(pending, { name: 'AbortError' })
  assert.ok(!existsSync(input.text))
})

// A self-contained one-page PDF with either a text operation or an empty stream.
function pdf(body: string) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + body.length + ' >>\nstream\n' + body + '\nendstream',
  ]
  let data = '%PDF-1.4\n'
  let refs = 'xref\n0 6\n0000000000 65535 f \n'
  for (const [i, obj] of objects.entries()) {
    refs += String(data.length).padStart(10, '0') + ' 00000 n \n'
    data += i + 1 + ' 0 obj\n' + obj + '\nendobj\n'
  }
  return data + refs + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + data.length + '\n%%EOF\n'
}

test(
  'Poppler extracts a PDF text layer, leaves empty pages empty and rejects corrupt data',
  {
    skip: sandbox || (!existsSync('/usr/bin/pdftotext') && 'Install pdftotext'),
  },
  async (t) => {
    for (const stream of ['BT /F1 12 Tf 30 140 Td (Public tide data) Tj ET', '']) {
      const input = await fixture(t, pdf(stream), 'application/pdf')
      await extractSource(input)
      const text = await readFile(input.text, 'utf8')
      if (stream) assert.equal(text.trim(), 'Public tide data')
      else assert.equal(text, '')
    }
    const corrupt = await fixture(t, 'private-diagnostics', 'application/pdf')
    await assert.rejects(extractSource(corrupt), /提取/)
    assert.ok(!existsSync(corrupt.text))
  },
)
