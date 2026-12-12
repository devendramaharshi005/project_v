"""Local BGE inference. No document storage or external inference requests."""
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

tokenizer = Tokenizer.from_file("tokenizer.json")
tokenizer.no_padding()
tokenizer.enable_truncation(max_length=512, stride=64)
options = ort.SessionOptions()
options.intra_op_num_threads = 2
model = ort.InferenceSession("model.onnx", options, providers=["CPUExecutionProvider"])
inputs = {item.name for item in model.get_inputs()}
lock = Lock()


def normalize(vector):
    return vector / max(float(np.linalg.norm(vector)), 1e-12)


def embed(text, query):
    if query:
        text = "Represent this sentence for searching relevant passages: " + text
    encoding = tokenizer.encode(text)
    pooled = np.zeros(384, dtype=np.float32)
    for window in [encoding, *encoding.overflowing]:
        ids = np.asarray([window.ids], dtype=np.int64)
        feed = dict(input_ids=ids, attention_mask=np.ones_like(ids), token_type_ids=np.zeros_like(ids))
        hidden = model.run(None, {k: feed[k] for k in inputs})[0]
        pooled += normalize(hidden[0, 0]) * len(window.ids)
    return normalize(pooled).tolist()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200 if self.path == "/health" else 404)
        self.end_headers()

    def do_POST(self):
        if self.path != "/embed":
            return self.send_error(404)
        size = int(self.headers.get("Content-Length", 0))
        if not 0 < size <= 8 * 1024 * 1024:
            return self.send_error(413)
        try:
            payload = json.loads(self.rfile.read(size))
            texts = payload["texts"]
            if not isinstance(texts, list) or not 1 <= len(texts) <= 512 or not all(isinstance(t, str) for t in texts):
                return self.send_error(400)
            vectors = []
            for text in texts:
                with lock:
                    vectors.append(embed(text, payload.get("query") is True))
            body = json.dumps(vectors, allow_nan=False).encode()
        except (ValueError, KeyError, TypeError):
            return self.send_error(400)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
