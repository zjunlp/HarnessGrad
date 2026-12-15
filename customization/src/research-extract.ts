import { spawn } from 'node:child_process'
import { constants, realpathSync } from 'node:fs'
import { open, unlink, type FileHandle } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { MIMEType } from 'node:util'
import { bubblewrap } from './codex.ts'
import { privateContent } from './planner-data.ts'

type Extraction = { raw: string; text: string; mediaType: string; signal: AbortSignal; codexBin?: string }

// HTMLParser decodes character references without rendering, resolving external
// entities or requesting embedded resources. Only the title travels separately.
const htmlParser = `
import io, json, sys
from html.parser import HTMLParser
skip = set("script style noscript template svg iframe object canvas audio video".split())
void = set("area base br col embed hr img input link meta param source track wbr".split())
blocks = set("article aside blockquote br div footer h1 h2 h3 h4 h5 h6 header hr li main p pre section tr".split())
class Reader(HTMLParser):
    def __init__(self):
        super().__init__()
        self.hidden = []
        self.in_title = False
        self.title = []

    def handle_starttag(self, name, attrs):
        if self.hidden:
            if self.hidden[-1] == name:
                self.hidden.append(name)
            return
        attrs = dict(attrs)
        if name in skip or "hidden" in attrs or attrs.get("aria-hidden") == "true":
            if name not in void:
                self.hidden.append(name)
        elif name == "title":
            self.in_title = True
        elif name in blocks:
            print()
        elif name in ("td", "th"):
            sys.stdout.write("\\t")

    def handle_endtag(self, name):
        if self.hidden:
            if self.hidden[-1] == name:
                self.hidden.pop()
        elif name == "title":
            self.in_title = False
        elif name in blocks:
            print()

    def handle_data(self, data):
        if not self.hidden:
            if self.in_title:
                self.title.append(data)
            else:
                sys.stdout.write(data)

reader = Reader()
sys.stdin.reconfigure(encoding=sys.argv[1], errors="strict")
for block in iter(lambda: sys.stdin.read(io.DEFAULT_BUFFER_SIZE), ""):
    reader.feed(block)
reader.close()
json.dump(" ".join("".join(reader.title).split()), sys.stderr)
`

function sandbox(pdf: boolean, encoding: string) {
  const libs = '/usr/lib/' + (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-linux-gnu'
  const executable = realpathSync(pdf ? '/usr/bin/pdftotext' : '/usr/bin/python3')
  const stdlib = '/usr/lib/' + basename(executable)
  return [
    '--unshare-user',
    '--unshare-net',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--cap-drop',
    'ALL',
    '--new-session',
    '--die-with-parent',
    '--clearenv',
    '--ro-bind',
    libs,
    libs,
    '--ro-bind-try',
    '/usr/lib64',
    '/usr/lib64',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--ro-bind',
    executable,
    '/bin/parser',
    ...(pdf ? ['--ro-bind-try', '/usr/share/poppler', '/usr/share/poppler'] : ['--ro-bind', stdlib, stdlib]),
    '--chdir',
    '/',
    '--remount-ro',
    '/',
    '--',
    '/bin/parser',
    ...(pdf ? ['-q', '-enc', 'UTF-8', '-', '-'] : ['-I', '-B', '-S', '-X', 'utf8', '-c', htmlParser, encoding]),
  ]
}

async function saveText(
  source: Readable,
  output: FileHandle,
  signal: AbortSignal,
  decoder = new TextDecoder('utf-8', { fatal: true }),
) {
  const configured = process.env.HG_CUSTOMIZATION_DOWNLOAD_BYTES?.trim()
  const limit = configured ? Number(configured) : Infinity
  if (configured && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error()
  let size = 0
  let visible = false
  async function write(text: string) {
    if (!text.length) return
    if (/[\x00-\x08\x0b\x0e-\x1f]/.test(text)) throw new Error()
    size += Buffer.byteLength(text)
    if (size > limit) throw new Error()
    visible ||= /\S/.test(text)
    await output.writeFile(text, { signal })
  }
  await pipeline(
    source,
    async (chunks: AsyncIterable<Buffer>) => {
      for await (const chunk of chunks) await write(decoder.decode(chunk, { stream: true }))
      await write(decoder.decode())
    },
    { signal },
  )
  return visible
}

async function parse(input: Extraction, raw: FileHandle, output: FileHandle, mime: MIMEType) {
  const { signal } = input
  const pdf = mime.essence === 'application/pdf'
  const decoder = new TextDecoder(pdf ? 'utf-8' : (mime.params.get('charset') ?? 'utf-8'), { fatal: true })
  if (!pdf && mime.essence !== 'text/html' && mime.essence !== 'application/xhtml+xml') {
    if (!/^(?:text\/.+|application\/(?:[\w.-]+\+)?(?:json|xml|yaml|csv|x-ndjson))$/.test(mime.essence))
      throw new Error()
    await saveText(raw.createReadStream(), output, signal, decoder)
    return {}
  }

  const codex = input.codexBin ?? process.env.HG_CODEX_BIN
  const bwrap = process.env.HG_BWRAP_BIN ?? (codex ? bubblewrap(codex) : '/usr/bin/bwrap')
  if (!isAbsolute(bwrap)) throw new Error()
  // Pass the already-open, read-only input on stdin. No download directory,
  // host configuration, model credentials or writable host mounts are visible.
  signal.throwIfAborted()
  const child = spawn(bwrap, sandbox(pdf, decoder.encoding), {
    cwd: '/',
    env: {},
    stdio: [raw.fd, 'pipe', 'pipe'],
    signal,
    killSignal: 'SIGKILL',
  })
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
  // A sandbox descendant can still own a pipe after its launcher exits.
  // Do not wait for the descendant to close stderr when cancelling extraction.
  const stop = () => {
    child.stdout!.destroy()
    child.stderr!.destroy()
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL')
  }
  child.once('error', stop)
  signal.addEventListener('abort', stop, { once: true })
  let metadata = ''
  child.stderr!.setEncoding('utf8').on('data', (data) => {
    if (!pdf) metadata += data
  })
  try {
    const visible = await saveText(child.stdout!, output, signal)
    if ((await closed) !== 0) throw new Error()
    // Poppler emits only whitespace and form feeds for image-only pages.
    if (!visible) await output.truncate(0)
    if (pdf) return {}
    const title = JSON.parse(metadata)
    return typeof title === 'string' && title && !privateContent(title) ? { title } : {}
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    await closed
  }
}

export async function extractSource(input: Extraction): Promise<{ title?: string }> {
  const { raw, text, signal } = input
  signal.throwIfAborted()
  let source: FileHandle | undefined
  let destination: FileHandle | undefined
  try {
    source = await open(raw, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await source.stat()
    if (!stat.isFile() || stat.nlink !== 1) throw new Error()
    destination = await open(text, 'wx', 0o600)
    const result = await parse(input, source, destination, new MIMEType(input.mediaType))
    signal.throwIfAborted()
    return result
  } catch {
    if (destination) await unlink(text).catch(() => {})
    signal.throwIfAborted()
    throw new Error('无法提取资料正文，请检查文件格式、字符编码及隔离环境。')
  } finally {
    await source?.close()
    await destination?.close()
  }
}
