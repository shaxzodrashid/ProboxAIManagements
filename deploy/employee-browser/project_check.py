"""Build a small offline site in memory and exercise it in a fresh Chromium.

Only the parent can select project files. Neither this process nor the browser
receives a filesystem path to the project, a command, a proxy or a real URL.
"""
import json
import os
import sys
from html.parser import HTMLParser
from urllib.parse import quote, urljoin
from playwright.sync_api import Error, expect, sync_playwright

ORIGIN = 'https://project.invalid/'
CSP = (
    "default-src 'none'; base-uri 'none'; form-action 'none'; "
    "frame-ancestors 'none'; worker-src 'none'; connect-src 'none'; "
    "style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; "
    "sandbox allow-scripts allow-same-origin"
)
MIME = {
    'html': ('document', 'text/html'),
    'css': ('stylesheet', 'text/css'),
    'js': ('script', 'text/javascript'),
}


def address(path):
    return ORIGIN + quote(path, safe="/-._~")


class StaticBuild(HTMLParser):
    """Resolve the static stylesheet and script graph before running anything."""
    def __init__(self, request):
        super().__init__()
        self.entry = address(request['entry'])
        self.assets = {}
        self.styles = 0
        self.failed = False
        for item in request['files']:
            path = item['path']
            kind, mime = MIME[path.rsplit('.', 1)[-1]]
            url = address(path)
            if (url in self.assets or (kind == 'document') != (url == self.entry)
                    or any(part in ('', '.', '..') for part in path.split('/'))):
                raise ValueError()
            self.assets[url] = (kind, mime, item['text'])
        self.feed(self.assets[self.entry][2])
        self.close()

    def handle_starttag(self, tag, attrs):
        fields = dict(attrs)
        if tag in ('base', 'iframe', 'frame', 'object', 'embed') or (
                tag == 'meta' and (fields.get('http-equiv') or '').lower() == 'refresh'):
            self.failed = True
        if tag == 'link' and 'stylesheet' in (fields.get('rel') or '').lower().split():
            path, kind = fields.get('href'), 'stylesheet'
            self.styles += 1
        elif tag == 'script' and 'src' in fields:
            path, kind = fields['src'], 'script'
        else:
            return
        if (not path or path.startswith(('/', '\\')) or ':' in path or
                self.assets.get(urljoin(self.entry, path), (None,))[0] != kind):
            self.failed = True


def check_layout(page, facts):
    # A hidden panel can fit initially and overflow only while expanded.
    # Keep any failure seen across either interaction cycle.
    fits = page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    facts['fitsViewport'] = facts.get('fitsViewport', True) and fits


def interact(page, request, facts):
    button = page.get_by_role('button', name=request['button'], exact=True)
    message = page.get_by_text(request['message'], exact=True)
    expect(button).to_have_count(1)
    expect(button).to_be_visible()
    expect(button).to_be_enabled()

    def check(key, visible):
        expect(message).to_have_count(1)
        if visible:
            expect(message).to_be_visible()
        else:
            expect(message).to_be_hidden()
        state = button.get_attribute('aria-expanded')
        if state is None:
            state = button.get_attribute('aria-pressed')
        facts[key] = True
        if state != str(visible).lower():
            facts['accessibleState'] = False
        check_layout(page, facts)

    facts['accessibleState'] = True
    check('initialHidden', False)
    button.click()
    check('firstClickVisible', True)
    button.click()
    check('secondClickHidden', False)
    # Reach the control using actual keyboard navigation, including when a
    # pointer handler moves focus after the click.
    for _ in range(20):
        page.keyboard.press('Tab')
        if button.evaluate('button => document.activeElement === button'):
            break
    else:
        facts['tabFocus'] = False
        return
    facts['tabFocus'] = True
    page.keyboard.press('Enter')
    check('enterVisible', True)
    page.keyboard.press('Space')
    check('spaceHidden', False)


def exercise(browser, site, request, width):
    context = browser.new_context(
        viewport={'width': width, 'height': 800}, offline=True,
        service_workers='block', accept_downloads=False, permissions=[])
    context.set_default_timeout(1800)
    page = context.new_page()
    served = []
    blocked = []
    errors = []
    facts = {}
    stage = 'load'

    def serve(route):
        resource = route.request
        url = resource.url
        asset = site.assets.get(url)
        if (not asset or resource.method != 'GET' or
                resource.resource_type != asset[0] or resource.frame != page.main_frame
                or len(served) >= 32 or (asset[0] == 'document' and served)):
            blocked.append(True)
            route.abort('blockedbyclient')
            return
        served.append(asset[0])
        route.fulfill(status=200, headers={
            'Content-Type': asset[1] + '; charset=utf-8',
            'Content-Security-Policy': CSP,
            'X-Content-Type-Options': 'nosniff',
            'X-DNS-Prefetch-Control': 'off',
            'Referrer-Policy': 'no-referrer',
            'Cache-Control': 'no-store',
        }, body=asset[2])

    def stop_socket(ws):
        blocked.append(True)
        ws.close()

    context.route('**/*', serve)
    context.route_web_socket('**/*', stop_socket)
    context.on('page', lambda other: (blocked.append(True), other.close()))
    page.on('download', lambda _: blocked.append(True))
    page.on('pageerror', lambda _: errors.append(True))
    page.on('console', lambda msg: errors.append(True) if msg.type == 'error' else None)
    page.on('requestfailed', lambda _: errors.append(True))
    try:
        page.goto(site.entry, wait_until='load', timeout=4000)
        facts['stylesheets'] = served.count('stylesheet')
        facts['stylesLoaded'] = facts['stylesheets'] == site.styles
        check_layout(page, facts)
        if request['button']:
            stage = 'interaction'
            interact(page, request, facts)
        stage = 'render'
        # Force real layout, paint and rasterization. Never export page bytes.
        page.screenshot(timeout=2000, animations='disabled')
        facts['rendered'] = True
        facts['entryUnchanged'] = page.url == site.entry
    except (AssertionError, Error):
        facts['failedStage'] = stage
    finally:
        context.close()
    return {
        'width': width, **facts, 'blockedRequests': len(blocked),
        'browserErrors': len(errors),
        'passed': (not blocked and not errors and 'failedStage' not in facts
                   and all(value is not False for value in facts.values())),
    }


def run(request):
    site = StaticBuild(request)
    report = {
        'kind': 'static_web', 'origin': 'offline_https_snapshot', 'files': len(site.assets),
        'build': 'invalid_static_reference' if site.failed else 'assembled',
        'interactionRequested': bool(request['button']), 'passed': False,
    }
    if site.failed:
        return report
    with sync_playwright() as api:
        browser = api.chromium.launch(
            channel=os.environ.get('PROBOXAI_BROWSER_CHANNEL'),
            chromium_sandbox=True, headless=True, timeout=7000,
            args=['--disable-background-networking', '--disable-extensions',
                  '--disable-sync', '--disable-component-update',
                  '--host-resolver-rules=MAP * ~NOTFOUND',
                  '--proxy-server=127.0.0.1:0', '--proxy-bypass-list=<-loopback>',
                  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'])
        try:
            report['engine'] = 'Chromium ' + browser.version
            report['viewports'] = [exercise(browser, site, request, width)
                                   for width in (390, 1280)]
            report['passed'] = all(item['passed'] for item in report['viewports'])
        finally:
            browser.close()
    return report


if __name__ == '__main__':
    # No browser console text, environment, file content or exception details
    # leave this subprocess. Startup and timeout failures have no receipt.
    expect.set_options(timeout=1200)
    print(json.dumps(run(json.loads(sys.stdin.buffer.read(4 * 1024 * 1024)))))
