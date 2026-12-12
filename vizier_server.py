#!/usr/bin/env python3
"""
Vizier server — YouTube transcripts, Wikipedia lookup, and optional OCR assist.

Install: pip install "youtube-transcript-api>=1.2,<2" "wikipedia-api>=0.12,<1"
Optional (OCR assist only): pip install "easyocr>=1.7,<2" pillow
Run:     python3 vizier_server.py [--port 11435] [--token-file PATH]

Every route except /health needs the access token in the X-Vizier-Token
header. The token lives in .vizier_token next to this script (created on first
start); the plugin reads it from there.
"""

import argparse
import base64
import hmac
import json
import os
import secrets
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

DEFAULT_PORT = 11435

# The only browser origin allowed to call this server. The plugin itself calls
# it from Obsidian; any other web page open on this machine is refused.
ALLOWED_ORIGIN = 'app://obsidian.md'

# Access token, loaded at start (see load_token).
TOKEN = ''

# Largest request body accepted (an OCR image, base64-encoded).
MAX_BODY_BYTES = 32 * 1024 * 1024

_ocr_reader = None


_NETWORK_ERROR_NAMES = ('ConnectionError', 'ConnectError', 'ProxyError', 'Timeout', 'TimeoutError')


def is_network_error(e: BaseException) -> bool:
    """True for a failure to reach the internet, whichever HTTP library raised it."""
    if isinstance(e, (ConnectionError, TimeoutError)):
        return True
    return any(any(n in cls.__name__ for n in _NETWORK_ERROR_NAMES) for cls in type(e).__mro__)


def load_token(path: str) -> str:
    """Read the access token, creating it (owner-only) on first start."""
    try:
        with open(path, encoding='utf-8') as f:
            token = f.read().strip()
        if token:
            return token
    except FileNotFoundError:
        pass
    token = secrets.token_urlsafe(32)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        f.write(token)
    return token


def get_ocr_reader():
    global _ocr_reader
    if _ocr_reader is None:
        import easyocr
        _ocr_reader = easyocr.Reader(['en'], gpu=False)
    return _ocr_reader


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args) -> None:
        pass  # silence default access logs

    def _origin_allowed(self) -> bool:
        """Requests with no Origin header (the plugin, curl) or the Obsidian origin pass."""
        origin = self.headers.get('Origin')
        if origin is None or origin == ALLOWED_ORIGIN:
            return True
        self._reply(403, {'error': 'origin not allowed'})
        return False

    def _token_ok(self) -> bool:
        """True when the request carries the access token; otherwise replies 401."""
        sent = self.headers.get('X-Vizier-Token', '')
        if TOKEN and hmac.compare_digest(sent.encode(), TOKEN.encode()):
            return True
        self._reply(401, {'error': 'missing or wrong access token'})
        return False

    def _read_body(self):
        """Return the request body, or None after replying when it is missing or too large."""
        try:
            length = int(self.headers.get('Content-Length', 0))
        except ValueError:
            length = -1
        if length < 0:
            self._reply(400, {'error': 'invalid Content-Length'})
            return None
        if length > MAX_BODY_BYTES:
            self._reply(413, {'error': 'request body too large'})
            return None
        return self.rfile.read(length)

    def do_OPTIONS(self) -> None:
        if not self._origin_allowed():
            return
        self.send_response(204)
        self._cors_headers()
        self.end_headers()

    def do_GET(self) -> None:
        if not self._origin_allowed():
            return
        parsed = urlparse(self.path)
        if parsed.path == '/health':
            self._reply(200, {'status': 'ok'})
            return
        if not self._token_ok():
            return
        if parsed.path == '/transcript':
            self._handle_transcript(parsed)
        elif parsed.path == '/models/status':
            self._handle_models_status()
        elif parsed.path == '/wiki/search':
            self._handle_wiki_search(parsed)
        elif parsed.path == '/wiki/page':
            self._handle_wiki_page(parsed)
        else:
            self._reply(404, {'error': 'not found'})

    def do_POST(self) -> None:
        if not self._origin_allowed():
            return
        if not self._token_ok():
            return
        path_part = urlparse(self.path).path
        if path_part == '/ocr':
            self._handle_ocr()
        elif path_part == '/models/download':
            self._handle_models_download()
        else:
            self._reply(404, {'error': 'not found'})

    def _handle_transcript(self, parsed) -> None:
        video_id = parse_qs(parsed.query).get('video_id', [None])[0]
        if not video_id:
            self._reply(400, {'error': 'missing video_id'})
            return
        try:
            from youtube_transcript_api import YouTubeTranscriptApi
            from youtube_transcript_api.formatters import TextFormatter
            transcript = YouTubeTranscriptApi().fetch(video_id)
            text = TextFormatter().format_transcript(transcript)
            self._reply(200, {'transcript': text})
        except ImportError:
            self._reply(503, {'error': 'youtube-transcript-api not installed. Run "Vizier: Setup / start Vizier server" to install dependencies.'})
        except Exception as e:
            self._upstream_failed(e, 'YouTube')

    def _handle_ocr(self) -> None:
        body = self._read_body()
        if body is None:
            return
        try:
            data = json.loads(body)
        except Exception:
            self._reply(400, {'error': 'invalid JSON'})
            return
        image_b64 = data.get('image', '')
        if not image_b64:
            self._reply(400, {'error': 'missing image field'})
            return
        try:
            img_bytes = base64.b64decode(image_b64)
            reader = get_ocr_reader()
            results = reader.readtext(img_bytes, detail=0, paragraph=True)
            self._reply(200, {'text': '\n'.join(results)})
        except ImportError:
            self._reply(503, {'error': 'easyocr not installed. Run "Vizier: Setup / start Vizier server" to install dependencies.'})
        except Exception as e:
            self._reply(500, {'error': str(e)})

    def _handle_wiki_search(self, parsed) -> None:
        qs = parse_qs(parsed.query)
        query = qs.get('q', [None])[0]
        limit = int(qs.get('limit', ['8'])[0])
        if not query:
            self._reply(400, {'error': 'missing q'})
            return
        try:
            import wikipediaapi
            wiki = wikipediaapi.Wikipedia(
                user_agent='Vizier-Obsidian-Plugin/1.0',
                language='en'
            )
            results = wiki.search(query, limit=limit)
            items = []
            for title, page in results.pages.items():
                snippet = ''
                if page.search_meta:
                    raw = page.search_meta.snippet or ''
                    # Strip HTML tags from snippet
                    import re
                    snippet = re.sub(r'<[^>]+>', '', raw).strip()
                items.append({'title': title, 'snippet': snippet})
            self._reply(200, {'results': items})
        except ImportError:
            self._reply(503, {'error': 'wikipedia-api not installed. Run: pip install wikipedia-api'})
        except Exception as e:
            self._upstream_failed(e, 'Wikipedia')

    def _handle_wiki_page(self, parsed) -> None:
        title = parse_qs(parsed.query).get('title', [None])[0]
        if not title:
            self._reply(400, {'error': 'missing title'})
            return
        try:
            import wikipediaapi
            wiki = wikipediaapi.Wikipedia(
                user_agent='Vizier-Obsidian-Plugin/1.0',
                language='en'
            )
            page = wiki.page(title)
            if not page.exists():
                self._reply(404, {'error': 'page not found'})
                return
            # Collect candidate images for the user to choose from (up to 12)
            image_urls = []
            skip_keywords = {'icon', 'logo', 'flag', 'map', 'seal', 'coat', 'blank',
                             'signature', 'stub', 'red_x', 'question_mark', 'edit-clear',
                             'arrow', 'bullet', 'star', 'check', 'cross', 'wikimedia'}
            try:
                infos = page.images.imageinfo()
                for img_title, info_list in infos.items():
                    t = img_title.lower()
                    if any(k in t for k in skip_keywords):
                        continue
                    if not (t.endswith('.jpg') or t.endswith('.jpeg') or t.endswith('.png')):
                        continue
                    if info_list and info_list[0].url:
                        image_urls.append(info_list[0].url)
                        if len(image_urls) >= 12:
                            break
            except Exception:
                pass  # image lookup is best-effort
            self._reply(200, {
                'title': page.title,
                'summary': page.summary,
                'extract': page.text[:4000],
                'url': page.fullurl,
                'image_urls': image_urls,
            })
        except ImportError:
            self._reply(503, {'error': 'wikipedia-api not installed. Run: pip install wikipedia-api'})
        except Exception as e:
            self._upstream_failed(e, 'Wikipedia')

    def _handle_models_status(self) -> None:
        import os
        model_dir = os.path.expanduser('~/.EasyOCR/model')
        cached = (
            os.path.isdir(model_dir)
            and any(f.endswith('.pth') for f in os.listdir(model_dir))
        )
        try:
            import easyocr as _  # noqa: F401
            installed = True
        except ImportError:
            installed = False
        self._reply(200, {'cached': cached, 'installed': installed})

    def _handle_models_download(self) -> None:
        import threading

        def download() -> None:
            try:
                get_ocr_reader()
            except Exception:
                pass

        threading.Thread(target=download, daemon=True).start()
        self._reply(202, {'status': 'downloading'})

    def _upstream_failed(self, e: Exception, service: str) -> None:
        if is_network_error(e):
            self._reply(502, {'error': f'Could not reach {service}. Check the internet connection and try again.'})
        else:
            self._reply(500, {'error': str(e)})

    def _cors_headers(self) -> None:
        self.send_header('Access-Control-Allow-Origin', ALLOWED_ORIGIN)
        self.send_header('Vary', 'Origin')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type, X-Vizier-Token')

    def _reply(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self._cors_headers()
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Vizier local server')
    parser.add_argument('--port', type=int, default=DEFAULT_PORT)
    parser.add_argument('--token-file', default=os.path.join(os.path.dirname(os.path.abspath(__file__)), '.vizier_token'))
    args = parser.parse_args()
    port = args.port
    TOKEN = load_token(args.token_file)
    # Threaded, so a slow page fetch or OCR run does not block /health.
    server = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    server.daemon_threads = True
    print(f'Vizier server running on http://127.0.0.1:{port}', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\nStopped.')
