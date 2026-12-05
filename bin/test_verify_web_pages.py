"""Regression coverage for releases that serve HTTP 200 with the wrong content."""
import unittest
from verify_web_pages import verify_browser_pages


PAGE = ('<title>splitboy web</title><div id="root"></div>'
        '<script type="module" src="/assets/web-123.js"></script>')


def healthy(url):
    return 'console.log("app loaded");' if '/assets/' in url else PAGE


class BrowserReleaseTests(unittest.TestCase):
    def test_all_browser_routes_and_modules_are_checked(self):
        urls = []

        def read(url):
            urls.append(url)
            return healthy(url)

        verify_browser_pages(read)
        self.assertEqual(len(urls), 10)
        self.assertIn('https://karaoke.boy.dev/', urls)
        self.assertIn('https://app.splitboy.com/?native=1', urls)
        self.assertIn('https://split.boy.dev/origin-migration/', urls)

    def test_nginx_welcome_page_is_not_a_successful_release(self):
        with self.assertRaisesRegex(RuntimeError, 'Browser entry is missing'):
            verify_browser_pages(lambda url: '<title>Welcome to nginx!</title>')

    def test_broken_secondary_origin_fails(self):
        with self.assertRaisesRegex(RuntimeError, 'karaoke.boy.dev'):
            verify_browser_pages(lambda url: '<title>Welcome to nginx!</title>'
                                 if url == 'https://karaoke.boy.dev/' else healthy(url))

    def test_spa_fallback_or_empty_body_cannot_replace_a_module(self):
        for body in (PAGE, '', '  \n'):
            with self.subTest(body=body), self.assertRaisesRegex(
                    RuntimeError, 'Browser module is missing'):
                verify_browser_pages(lambda url: body if '/assets/' in url else PAGE)

    def test_source_html_cannot_replace_a_build(self):
        with self.assertRaisesRegex(RuntimeError, 'Unbuilt browser module'):
            verify_browser_pages(lambda url: PAGE.replace('/assets/web-123.js', '/src/main.tsx'))


if __name__ == '__main__':
    unittest.main()
