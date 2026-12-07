"""Local, bounded E5 inference. No document upload, chat LLM or implicit model download.

Run with DANIELA_EMBEDDING_MODEL_DIR and DANIELA_EMBEDDING_SECRET set.
One inference worker, priority for interactive queries, bounded request queue.
"""
import hashlib
import hmac
import json
import itertools
import os
import pathlib
import queue
import threading
import time
from concurrent.futures import Future
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

PROFILE = "e5-small-614241f-int8-v1"
MODEL_SHA = "dd476dd0c2514e9b9be83aeb3853fac0763e0bdf4a71645407587d77c48a2d88"
TOKENIZER_SHA = "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39"
ROOT = pathlib.Path(os.environ["DANIELA_EMBEDDING_MODEL_DIR"])
SECRET = os.environ["DANIELA_EMBEDDING_SECRET"]
if len(SECRET) < 32:
    raise RuntimeError("Embedding service requires a private secret of at least 32 characters")
for name, expected in [("model_qint8_avx512_vnni.onnx", MODEL_SHA), ("tokenizer.json", TOKENIZER_SHA)]:
    with (ROOT / name).open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != expected:
            raise RuntimeError("Model artifact checksum mismatch: " + name)
tokenizer = Tokenizer.from_file(str(ROOT / "tokenizer.json"))
tokenizer.no_truncation()
tokenizer.no_padding()
options = ort.SessionOptions()
options.intra_op_num_threads = 2
options.inter_op_num_threads = 1
session = ort.InferenceSession(str(ROOT / "model_qint8_avx512_vnni.onnx"), options, providers=["CPUExecutionProvider"])
jobs = queue.PriorityQueue(maxsize=16)
job_sequence = itertools.count()


def utf16_offset(text, index):
    return len(text[:index].encode("utf-16-le")) // 2


def prepare(text, kind):
    if not isinstance(text, str) or not text.strip() or len(text) > 50000:
        raise ValueError("Invalid embedding text")
    encoded = tokenizer.encode(text, add_special_tokens=False)
    if kind == "query":
        end = len(text) if len(encoded.ids) <= 256 else encoded.offsets[255][1]
        return [{"text": "query: " + text[:end], "start": 0, "end": utf16_offset(text, end), "truncated": end < len(text)}]
    if kind != "passage":
        raise ValueError("Invalid embedding kind")
    windows = []
    for start in range(0, len(encoded.ids), 336):
        stop = min(start + 384, len(encoded.ids))
        lo = encoded.offsets[start][0] if start else 0
        hi = encoded.offsets[stop][0] if stop < len(encoded.ids) else len(text)
        windows.append({"text": "passage: " + text[lo:hi], "start": utf16_offset(text, lo), "end": utf16_offset(text, hi)})
        if stop == len(encoded.ids):
            break
    if not windows:
        raise ValueError("No tokens in passage")
    return windows


def embed(texts):
    if not isinstance(texts, list) or not 1 <= len(texts) <= 16:
        raise ValueError("Batch must contain 1 to 16 prepared inputs")
    encodings = []
    for text in texts:
        if not isinstance(text, str) or not text.startswith(("query: ", "passage: ")):
            raise ValueError("Missing E5 prefix")
        enc = tokenizer.encode(text)
        if len(enc.ids) > 512:
            raise ValueError("Prepared input exceeds model limit; no silent truncation")
        encodings.append(enc)
    width = max(len(e.ids) for e in encodings)
    ids = np.full((len(texts), width), 1, dtype=np.int64)
    mask = np.zeros_like(ids)
    for i, enc in enumerate(encodings):
        ids[i, :len(enc.ids)] = enc.ids
        mask[i, :len(enc.ids)] = 1
    inputs = {"input_ids": ids, "attention_mask": mask, "token_type_ids": np.zeros_like(ids)}
    hidden = session.run(None, {x.name: inputs[x.name] for x in session.get_inputs()})[0]
    pooled = (hidden * mask[..., None]).sum(axis=1) / mask.sum(axis=1)[:, None]
    pooled /= np.linalg.norm(pooled, axis=1, keepdims=True)
    if pooled.shape != (len(texts), 384) or not np.isfinite(pooled).all():
        raise ValueError("Invalid model output")
    return pooled.tolist()


def worker():
    while True:
        _, _, future, texts, deadline = jobs.get()
        try:
            if time.monotonic() > deadline or future.cancelled():
                future.cancel()
            else:
                result = embed(texts)
                if not future.cancelled():
                    future.set_result(result)
        except Exception as exc:
            if not future.cancelled():
                future.set_exception(exc)
        finally:
            jobs.task_done()


inference_worker = threading.Thread(target=worker, daemon=True)
inference_worker.start()


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(35)
        super().setup()

    def log_message(self, *_args):
        pass  # Never log student queries or document text.

    def reply(self, status, payload):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def do_GET(self):
        if self.path != "/health":
            return self.reply(404, {"error": "NOT_FOUND"})
        ready = inference_worker.is_alive()
        self.reply(200 if ready else 503, {"ready": ready, "profile": PROFILE, "dimensions": 384, "queue": jobs.qsize()})

    def do_POST(self):
        if not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + SECRET):
            return self.reply(401, {"error": "UNAUTHORIZED"})
        future = None
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 1048576:
                return self.reply(413, {"error": "BODY_LIMIT"})
            data = json.loads(self.rfile.read(size))
            if data.get("profile") != PROFILE:
                return self.reply(409, {"error": "PROFILE_MISMATCH"})
            if self.path == "/prepare":
                result = {"windows": prepare(data["text"], data["kind"])}
            elif self.path == "/embed":
                interactive = data.get("kind") == "query"
                future = Future()
                deadline = time.monotonic() + (1.7 if interactive else 30)
                # A monotonic timestamp can tie on Windows. Never compare Future objects:
                # heapq would leave an unaccounted item when a tie raises TypeError.
                jobs.put_nowait((0 if interactive else 10, next(job_sequence), future, data["texts"], deadline))
                result = {"vectors": future.result(timeout=1.8 if interactive else 31)}
            else:
                return self.reply(404, {"error": "NOT_FOUND"})
            self.reply(200, {"profile": PROFILE, **result})
        except (TimeoutError, queue.Full):
            if future:
                future.cancel()
            self.reply(503, {"error": "EMBEDDING_BUSY"})
        except Exception:
            self.reply(422, {"error": "EMBEDDING_INVALID_INPUT"})


class BoundedServer(ThreadingHTTPServer):
    slots = threading.BoundedSemaphore(20)
    daemon_threads = True

    def process_request(self, request, address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()


print(json.dumps({"ready": True, "profile": PROFILE}), flush=True)
BoundedServer(("127.0.0.1", int(os.environ.get("DANIELA_EMBEDDING_PORT", "8766"))), Handler).serve_forever()
