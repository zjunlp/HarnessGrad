"""Index saved HTML by headings while keeping navigation links available."""
from email.message import Message
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit

_HEADINGS = frozenset(('h1', 'h2', 'h3', 'h4', 'h5', 'h6'))
_INACTIVE = frozenset(('script', 'style', 'template', 'noscript', 'svg'))
_CHROME = _INACTIVE | {'head', 'nav', 'footer', 'aside', 'form'}
_HEAD = frozenset(('base', 'head', 'link', 'meta', 'noscript', 'script', 'style', 'template', 'title'))
_BLOCKS = frozenset(('article', 'main', 'section', 'div', 'p', 'pre', 'li', 'ul', 'ol',
                     'blockquote', 'dl', 'dt', 'dd', 'table', 'caption', 'tr', 'br', 'hr'))


def _words(value):
    return ' '.join(value.split())


class _Encoding(HTMLParser):
    charset = None

    def handle_starttag(self, tag, attributes):
        if tag != 'meta' or self.charset:
            return
        attrs = dict(attributes)
        self.charset = attrs.get('charset')
        if not self.charset and (attrs.get('http-equiv') or '').lower() == 'content-type' and attrs.get('content'):
            headers = Message()
            headers['Content-Type'] = attrs['content']
            self.charset = headers.get_content_charset()


def html_encoding(prefix):
    parser = _Encoding()
    parser.feed(prefix.decode('latin-1'))
    return parser.charset


class _Document(HTMLParser):
    def __init__(self, url, target):
        super().__init__(convert_charrefs=True)
        self.url = url
        self.target = target
        self.sections = []
        self.links = {}
        self.chrome = []
        self.heading = None
        self.heading_text = []
        self.page_title = []
        self.in_title = False
        self.anchor = None
        self.anchor_text = []
        self.output = None
        self.cells = 0

    def _new_section(self, title, level):
        if self.output is not None:
            self.output.close()
        locator = f'section-{len(self.sections) + 1}'
        self.sections.append({'locator': locator, 'title': title, 'level': level})
        self.output = (self.target / f'{locator}.txt').open('w', encoding='utf-8')

    def _end_heading(self):
        if self.heading is None:
            return
        title = _words(''.join(self.heading_text))
        if title:
            level = int(self.heading[-1])
            self._new_section(title, level)
            self.output.write(f'{"#" * level} {title}\n\n')
        self.heading = None
        self.heading_text.clear()

    def _end_anchor(self):
        if self.anchor is not None:
            label = _words(''.join(self.anchor_text))
            previous = self.links.get(self.anchor)
            if previous is None or not previous['title']:
                self.links[self.anchor] = {'url': self.anchor, 'title': label}
        self.anchor = None
        self.anchor_text.clear()

    def _line(self):
        if self.output is not None:
            self.output.write('\n')

    def handle_starttag(self, tag, attributes):
        # HTML permits omission of </head> before body content.
        if self.chrome == ['head'] and tag not in _HEAD:
            self.chrome.clear()
            self.in_title = False
        if tag == 'title' and self.chrome == ['head']:
            self.in_title = True
            return
        if not any(block in _INACTIVE for block in self.chrome) and tag == 'a':
            self._end_anchor()
            href = dict(attributes).get('href')
            if href and not href.startswith('#'):
                try:
                    url = urljoin(self.url, href)
                    if urlsplit(url).scheme == 'https':
                        self.anchor = url
                except ValueError:
                    pass
        if tag in _CHROME:
            self.chrome.append(tag)
            return
        if self.chrome:
            return
        if tag in _HEADINGS:
            self._end_heading()
            self.heading = tag
        elif tag in _BLOCKS:
            self._line()
            if tag == 'tr':
                self.cells = 0
        elif tag in ('td', 'th'):
            if self.cells and self.output is not None:
                self.output.write(' | ')
            self.cells += 1

    def handle_endtag(self, tag):
        if tag == 'a':
            self._end_anchor()
        if tag == 'title':
            self.in_title = False
        if self.chrome:
            if tag in self.chrome:
                # Closing an ignored container also ends any unclosed ignored children.
                while self.chrome.pop() != tag:
                    pass
                if tag == 'head':
                    self.in_title = False
            return
        if tag == self.heading:
            self._end_heading()
        elif tag in _BLOCKS:
            self._line()

    def handle_data(self, data):
        if self.anchor is not None and not any(block in _INACTIVE for block in self.chrome):
            self.anchor_text.append(data)
        if self.in_title:
            self.page_title.append(data)
        elif self.chrome == ['head'] and data.strip():
            self.chrome.clear()
        if self.chrome:
            return
        if self.heading is not None:
            self.heading_text.append(data)
        else:
            if self.output is None:
                if not data.strip():
                    return
                self._new_section('Overview', 1)
            self.output.write(data)

    def finish(self):
        try:
            self.close()
            self._end_heading()
            self._end_anchor()
            return {'title': _words(''.join(self.page_title)), 'sections': self.sections,
                    'links': list(self.links.values())}
        finally:
            self.close_output()

    def close_output(self):
        if self.output is not None:
            self.output.close()


def index_html(*, original, url, encoding, target, check_deadline):
    parser = _Document(url, target)
    try:
        with original.open(encoding=encoding, errors='replace') as stream:
            while True:
                check_deadline()
                chunk = stream.read(64 * 1024)
                if not chunk:
                    return parser.finish()
                parser.feed(chunk)
    finally:
        parser.close_output()
