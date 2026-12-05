"""Check the browser entry and its built module on each served origin."""
from html.parser import HTMLParser
import subprocess
from urllib.parse import urljoin


class BrowserEntry(HTMLParser):
    def __init__(self):
        super().__init__()
        self.has_root = False
        self.modules = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'div' and attrs.get('id') == 'root':
            self.has_root = True
        if tag == 'script' and attrs.get('type') == 'module' and attrs.get('src'):
            self.modules.append(attrs['src'])


def fetch(url):
    return subprocess.check_output(
        ['curl', '-fsS', '--max-time', '20', url], text=True)


def verify_browser_pages(read=fetch):
    for url in ('https://split.boy.dev/', 'https://split.boy.dev/karaoke',
                'https://karaoke.boy.dev/', 'https://app.splitboy.com/?native=1',
                'https://split.boy.dev/origin-migration/'):
        html = read(url)
        entry = BrowserEntry()
        entry.feed(html)
        if ('<title>splitboy web</title>' not in html or not entry.has_root
                or not entry.modules):
            raise RuntimeError(f'Browser entry is missing at {url}')
        for module in entry.modules:
            if not module.startswith('/assets/'):
                raise RuntimeError(f'Unbuilt browser module at {url}: {module}')
            body = read(urljoin(url, module))
            if not body.strip() or body.lstrip().startswith('<'):
                raise RuntimeError(f'Browser module is missing at {url}: {module}')


if __name__ == '__main__':
    verify_browser_pages()
    print('Splitboy, Karaoke Boy, native shell and migration entries verified')
