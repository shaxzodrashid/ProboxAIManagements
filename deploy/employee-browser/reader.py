"""A disposable, read-only Chromium reader. Receives one admitted URL via stdin."""
import http.client
import ipaddress
import json
import os
import socket
import ssl
import sys
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

MAX_PAGE = 2_000_000


def public_addresses(host):
    records = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM, family=socket.AF_INET)
    ips = [ipaddress.ip_address(record[4][0]) for record in records]
    if not ips or any(not ip.is_global or ip.is_multicast or ip.is_reserved for ip in ips):
        raise ValueError('Invalid destination')
    return [str(ip) for ip in ips]


def fetch_page(url, allowed):
    target = urlsplit(url)
    host = target.hostname
    if (target.scheme != 'https' or not host or host not in allowed or target.port
            or target.username or target.password or target.query or target.fragment):
        raise ValueError('Unsupported destination')
    address = public_addresses(host)[0]
    # Resolve once. TLS still authenticates the original hostname.
    conn = http.client.HTTPSConnection(host, timeout=8, context=ssl.create_default_context())
    conn._create_connection = lambda *args, **kwargs: socket.create_connection((address, 443), 8)
    try:
        conn.request('GET', target.path or '/', headers={
            'Accept': 'text/html,text/plain', 'Accept-Encoding': 'identity',
            'User-Agent': 'ProboxAI-Project-Reader/1.0',
        })
        response = conn.getresponse()
        mime = response.headers.get_content_type()
        if (response.status != 200 or mime not in ('text/html', 'text/plain')
                or response.headers.get('Content-Encoding', 'identity') != 'identity'):
            raise ValueError('Unsupported response')
        data = response.read(MAX_PAGE + 1)
        if len(data) > MAX_PAGE:
            raise ValueError('Page too large')
        return mime, data
    finally:
        conn.close()


def read_page(url, actions, mime, data):
    # No browser network, persistent state, user profile, executable page scripts,
    # CSS subrequests, popups, uploads or arbitrary selectors.
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, chromium_sandbox=True,
                                     channel=os.getenv('PROBOXAI_BROWSER_CHANNEL') or None,
                                     args=['--disable-background-networking', '--disable-sync',
                                           '--host-resolver-rules=MAP * ~NOTFOUND'])
        try:
            context = browser.new_context(java_script_enabled=False, service_workers='block',
                                          accept_downloads=False, offline=True)
            def intercept(route):
                if (route.request.url == url and route.request.resource_type == 'document'
                        and route.request.method == 'GET' and route.request.frame == page.main_frame):
                    return route.fulfill(status=200, headers={
                        'Content-Type': mime + '; charset=utf-8',
                        'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'",
                        'Referrer-Policy': 'no-referrer',
                    }, body=data)
                return route.abort()
            context.route('**/*', intercept)
            page = context.new_page()
            page.set_default_timeout(2500)
            page.goto(url, wait_until='domcontentloaded', timeout=8000)
            if page.url != url:
                raise ValueError('Page moved')
            observations = []
            for action in actions:
                label = action['text']
                if action['kind'] == 'expand':
                    element = page.locator('details:not([open]) > summary').get_by_text(label, exact=True)
                    # A summary normally contains its own text rather than a child.
                    if not element.count():
                        element = page.get_by_text(label, exact=True).and_(page.locator('details:not([open]) > summary'))
                    if element.count() == 1:
                        element.click()
                        observations.append('Expanded ' + label)
                    else:
                        observations.append('No unique disclosure: ' + label)
                elif action['kind'] == 'find':
                    location = page.get_by_text(label, exact=False).first
                    if location.count() and location.is_visible():
                        location.scroll_into_view_if_needed()
                        text = page.locator('body').inner_text()
                        start = max(text.casefold().find(label.casefold()) - 250, 0)
                        observations.append(text[start:start+1000])
                    else:
                        observations.append('Text not visible: ' + label)
                elif action['kind'] == 'headings':
                    observations.append('\n'.join(page.locator('h1,h2,h3').all_inner_texts()[:60])[:1500])
                elif action['kind'] == 'table':
                    tables = page.locator('table').filter(has_text=label)
                    observations.append(tables.first.inner_text()[:2000] if tables.count() else 'Table not found')
                else:
                    raise ValueError('Unsupported operation')
            body = page.locator('body').inner_text().strip()
            if page.url != url or not body:
                raise ValueError('Page unavailable')
            return {'url': url, 'title': page.title()[:200], 'observations': observations, 'text': body[:6000]}
        finally:
            browser.close()


def main():
    if sys.argv[1:] == ['--test']:
        sample = b'<title>Example</title><h1>Returns</h1><details><summary>Policy</summary><p>Seven days</p></details><table><tr><td>Status</td><td>Ready</td></tr></table><script>document.write("unsafe")</script><iframe src="https://invalid.test"></iframe>'
        result = read_page('https://example.test/', [
            {'kind':'headings','text':''}, {'kind':'expand','text':'Policy'},
            {'kind':'find','text':'Seven days'}, {'kind':'table','text':'Status'}
        ], 'text/html', sample)
        assert 'Seven days' in result['text'] and 'unsafe' not in result['text']
        assert 'Ready' in result['observations'][-1]
        assert result['observations'][1] == 'Expanded Policy'
        print('Offline Chromium reader passed')
        return
    payload = json.load(sys.stdin)
    mime, content = fetch_page(payload['url'], os.environ['PROBOXAI_EMPLOYEE_BROWSER_HOSTS'].split(','))
    print(json.dumps(read_page(payload['url'], payload['actions'], mime, content)))


if __name__ == '__main__':
    main()
