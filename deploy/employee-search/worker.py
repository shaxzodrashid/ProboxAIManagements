"""Loopback-only E5 Uzbek encoder. The serving process never downloads anything."""
import argparse
import hashlib
import hmac
import json
import os
import re
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REVISION = 'cd44f8a160515d4065bb2f2712167346522a1d75'
GENERATION = 'e5-uz-v3:' + REVISION + ':fp32:lex1:chunk1'
FILES = {
    'config.json': '4dd0f0ac41b94c50697129c64547fce6df17db31a942bb2064a29006424b6cf0',
    'tokenizer_config.json': 'e0cb630bdc4998f1c2740f6be60ed2bae6ebc27eee8c559e4d4e3565a62df4d3',
    'tokenizer.json': 'c0cb7277b7f6efc61e33bc5daf6f17142babb0bb68b2d5dd600c96471a90c62e',
    'model.safetensors': '7f3b7778ea857619bc0b522021aa2fae586b87a9e23c0dfce5c37572d1af7ec9',
}


def verify(path, download):
    for name, expected in FILES.items():
        target = path / name
        if download and not target.is_file():
            path.mkdir(parents=True, exist_ok=True)
            url = 'https://huggingface.co/Dovud-Asadov/e5-uz-v3/resolve/' + REVISION + '/' + name
            temp = path / (name + '.part')
            urllib.request.urlretrieve(url, temp)
            if checksum(temp) != expected:
                raise ValueError('Invalid checksum for ' + name)
            temp.replace(target)
        if checksum(target) != expected:
            raise ValueError('Invalid checkpoint file ' + name)


def checksum(path):
    with path.open('rb') as handle:
        return hashlib.file_digest(handle, 'sha256').hexdigest()


def windows(tokenizer, text):
    # Token offsets are Unicode code points. The API converts to UTF-16 on hydration.
    offsets = tokenizer(text, add_special_tokens=False, return_offsets_mapping=True,
                        truncation=False, verbose=False)['offset_mapping']
    start = 0
    while start < len(offsets):
        stop = min(start + 384, len(offsets))
        left = offsets[start][0] if start else 0
        right = offsets[stop - 1][1] if stop < len(offsets) else len(text)
        if stop < len(offsets):
            floor = offsets[start + 300][0]
            boundary = max(text.rfind('\n#', floor, right), text.rfind('\n\n', floor, right))
            if boundary > floor:
                while stop > start + 300 and offsets[stop - 1][1] > boundary:
                    stop -= 1
                right = offsets[stop - 1][1]
        if right > left:
            yield left, right
        if stop == len(offsets):
            break
        start = stop - 32


class Encoder:
    def __init__(self, path):
        os.environ['HF_HUB_OFFLINE'] = '1'
        os.environ['TOKENIZERS_PARALLELISM'] = 'false'
        import torch
        from transformers import AutoModel, AutoTokenizer
        torch.set_num_threads(4)
        self.torch = torch
        self.lock = threading.Lock()
        self.query_key = os.urandom(32)
        self.queries = {}
        self.tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True, trust_remote_code=False)
        self.model = AutoModel.from_pretrained(path, local_files_only=True, trust_remote_code=False,
                                               use_safetensors=True).float().cpu().eval()

    def encode(self, kind, texts, scope=None):
        if (kind not in ('query', 'passage') or not isinstance(texts, list)
                or not 1 <= len(texts) <= (1 if kind == 'query' else 32)
                or any(not isinstance(t, str) or not t.strip() for t in texts)
                or sum(map(len, texts)) > (512 if kind == 'query' else 250000)):
            raise ValueError()
        # Repeated lookups can share the numerical query only. No source,
        # query text, hit, grant or ranking is cached. Every lookup still
        # reaches this authenticated service and runs live DB authorization.
        key = None
        if kind == 'query' and scope is not None:
            if not isinstance(scope, str) or not re.fullmatch('[0-9a-f]{64}', scope):
                raise ValueError()
            key = hmac.digest(self.query_key, (scope + texts[0]).encode(), 'sha256')
            with self.lock:
                now = time.monotonic()
                while self.queries:
                    oldest = next(iter(self.queries))
                    if self.queries[oldest][0] > now:
                        break
                    del self.queries[oldest]
                if key in self.queries:
                    return self.queries[key][1]
        chunks = []
        for i, text in enumerate(texts):
            ranges = [(0, len(text))] if kind == 'query' else windows(self.tokenizer, text)
            for start, end in ranges:
                chunks.append({'index': i, 'start': start, 'end': end})
        if not chunks or len(chunks) > 768:
            raise ValueError()
        with self.torch.inference_mode():
            for offset in range(0, len(chunks), 8):
                group = chunks[offset:offset + 8]
                values = [kind + ': ' + texts[c['index']][c['start']:c['end']] for c in group]
                tokens = self.tokenizer(values, padding=True, truncation=False, return_tensors='pt')
                if tokens['input_ids'].shape[1] > 512:
                    raise ValueError()
                with self.lock:
                    states = self.model(**tokens).last_hidden_state
                mask = tokens['attention_mask'].unsqueeze(-1)
                pooled = (states * mask).sum(1) / mask.sum(1).clamp_min(1)
                vectors = self.torch.nn.functional.normalize(pooled.float(), p=2, dim=1)
                if vectors.shape[1] != 768 or not self.torch.isfinite(vectors).all():
                    raise ValueError()
                for c, v in zip(group, vectors.tolist()):
                    c['vector'] = v
        result = {'generation': GENERATION, 'chunks': chunks}
        if key is not None:
            with self.lock:
                self.queries.pop(key, None)
                if len(self.queries) >= 128:
                    del self.queries[next(iter(self.queries))]
                self.queries[key] = (time.monotonic() + 60, result)
        return result


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        if (self.path != '/encode' or not hmac.compare_digest(
                self.headers.get('Authorization', ''), 'Bearer ' + self.server.token)):
            self.send_error(403)
            return
        if not self.server.slots.acquire(blocking=False):
            self.send_error(503)
            return
        try:
            self.connection.settimeout(10)
            n = int(self.headers.get('Content-Length', '0'))
            if not 1 <= n <= 1500000:
                raise ValueError()
            payload = json.loads(self.rfile.read(n))
            if payload.get('generation') != GENERATION:
                raise ValueError()
            result = self.server.encoder.encode(payload['kind'], payload['texts'], payload.get('scope'))
            body = json.dumps(result, allow_nan=False, separators=(',', ':')).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (ConnectionError, TimeoutError):
            pass
        except Exception:
            self.send_error(422, 'Embedding unavailable')
        finally:
            self.server.slots.release()


def self_test(encoder):
    source = 'O‘zbekiston haqidagi ma’lumotlar. ' * 280
    chunks = encoder.encode('passage', [source])['chunks']
    assert chunks[0]['start'] == 0 and chunks[-1]['end'] == len(source)
    assert all(0 < b['start'] < a['end'] for a, b in zip(chunks, chunks[1:]))
    docs = ['Mijozga berilgan narx taklifi yetti kun amal qiladi.',
            'The gallery stores design drafts and logos.', 'План отпуска команды на лето.']
    vectors = encoder.encode('passage', docs)['chunks']
    queries = ['Narx taklifi qancha vaqtga amal qiladi?', 'Where are the logos?', 'График отпусков']
    matches, timings = [], []
    for q in queries:
        start = time.monotonic()
        v = encoder.encode('query', [q])['chunks'][0]['vector']
        assert len(v) == 768 and abs(sum(x*x for x in v) - 1) < 1e-5
        scores = [sum(x*y for x, y in zip(v, d['vector'])) for d in vectors]
        matches.append(scores.index(max(scores)))
        timings.append(round((time.monotonic() - start) * 1000))
    print(json.dumps({'generation': GENERATION, 'chunks': len(chunks), 'top': matches, 'ms': timings}))
    assert matches == [0, 1, 2]
    first = encoder.encode('query', [queries[0]], 'a' * 64)
    assert first is encoder.encode('query', [queries[0]], 'a' * 64)
    assert first is not encoder.encode('query', [queries[0]], 'b' * 64)
    assert len(encoder.queries) == 2


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--model-dir', required=True, type=Path)
    parser.add_argument('--download', action='store_true')
    parser.add_argument('--test', action='store_true')
    args = parser.parse_args()
    verify(args.model_dir, args.download)
    if args.download and not args.test:
        raise SystemExit()
    encoder = Encoder(args.model_dir)
    if args.test:
        self_test(encoder)
    else:
        token = os.environ.get('PROBOXAI_E5_TOKEN', '')
        if not re.fullmatch('[A-Za-z0-9_-]{32,256}', token):
            raise ValueError('Configure a private PROBOXAI_E5_TOKEN')
        encoder.encode('query', ['ready'])
        with ThreadingHTTPServer(('127.0.0.1', int(os.environ.get('PROBOXAI_E5_PORT', '8997'))), Handler) as server:
            server.token = token
            server.slots = threading.BoundedSemaphore(8)
            server.encoder = encoder
            print('Employee search encoder ready', flush=True)
            server.serve_forever()
