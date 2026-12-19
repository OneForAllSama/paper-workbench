"""Offline NAIP API tests. Run with python3 -B tests/naip_api_test.py."""

import hashlib
import importlib.util
import io
import json
import math
import os
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from threading import Event, Thread
from unittest.mock import Mock, patch


path = Path(__file__).resolve().parents[1] / "tools" / "naip-api" / "server.py"
spec = importlib.util.spec_from_file_location("naip_api", path)
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)

MODEL = "ssocean/NAIP"
KEY = "private-test-key"
KEY_DIGEST = hashlib.sha256(KEY.encode()).hexdigest()
PAPER = {
    "title": "Private Synthetic Title",
    "abstract": ("Private synthetic abstract for offline testing. " * 10).strip(),
    "model": MODEL,
}


class NaipApiTests(unittest.TestCase):
    def setUp(self):
        self.predict = Mock(return_value=(0.3600255, -0.800012))

    def post(self, data=PAPER, *, path="/v1/impact", key=None, auth=None, digest=None,
             content_type="application/json", length=True, method="POST", handler=None):
        """Pass a complete HTTP request to the real handler through byte streams."""
        body = data if isinstance(data, bytes) else json.dumps(data).encode()
        headers = [
            f"{method} {path} HTTP/1.1", "Host: 127.0.0.1:8765", "Connection: close",
            f"Content-Type: {content_type}",
        ]
        if length:
            headers.append(f"Content-Length: {len(body)}")
        for value in auth if isinstance(auth, list) else [auth]:
            if value:
                headers.append(f"Authorization: {value}")
        request = ("\r\n".join(headers) + "\r\n\r\n").encode() + body
        socket = Mock()
        socket.makefile.return_value = io.BytesIO(request)
        reply = bytearray()
        socket.sendall.side_effect = reply.extend
        handler = handler or server.make_handler(self.predict, api_key=key, key_sha256=digest)
        logs = io.StringIO()
        with redirect_stdout(logs), redirect_stderr(logs):
            handler(socket, ("127.0.0.1", 12345), Mock())
        for private in (PAPER["title"], PAPER["abstract"], KEY, KEY_DIGEST):
            self.assertNotIn(private, logs.getvalue())
            self.assertNotIn(private.encode(), reply)
        head, payload = bytes(reply).split(b"\r\n\r\n", 1)
        return int(head.split()[1]), payload

    def test_default_binding_is_loopback_only(self):
        with patch.object(server, "HTTPServer") as listener:
            server.make_server(self.predict)
        self.assertEqual(listener.call_args.args[0], ("127.0.0.1", 8765))
        self.predict.assert_not_called()

    def test_container_refuses_unauthenticated_or_invalid_configuration(self):
        with patch.object(server, "ThreadingHTTPServer") as listener:
            for invalid in ({}, {"api_key": " "}, {"key_sha256": ""},
                            {"key_sha256": "g" * 64}, {"key_sha256": "a" * 63},
                            {"api_key": KEY, "key_sha256": KEY_DIGEST}):
                with self.assertRaises(ValueError):
                    server.make_server(self.predict, host="0.0.0.0", **invalid)
            listener.assert_not_called()
            server.make_server(self.predict, host="0.0.0.0", port=9000, key_sha256=KEY_DIGEST)
            self.assertEqual(listener.call_args.args[0], ("0.0.0.0", 9000))

    def test_container_cli_uses_only_its_own_credentials_before_loading(self):
        argv = ["server.py", "--base-dir", "base", "--adapter-dir", "adapter", "--host", "0.0.0.0"]
        logs = io.StringIO()
        with patch.object(sys, "argv", argv), patch.dict(os.environ, {"HF_TOKEN": KEY}, clear=True), \
                patch.object(server, "load_predictor") as load, patch.object(server, "make_server") as make, \
                redirect_stderr(logs), redirect_stdout(logs):
            with self.assertRaises(SystemExit):
                server.main()
            load.assert_not_called()
            make.assert_not_called()
            os.environ["PAPER_WORKBENCH_NAIP_KEY_SHA256"] = KEY_DIGEST
            server.main()
            make.assert_called_once_with(load.return_value, host="0.0.0.0", port=8765,
                                         api_key=None, key_sha256=KEY_DIGEST)
        self.assertNotIn(KEY, logs.getvalue())
        self.assertNotIn(KEY_DIGEST, logs.getvalue())

    def test_digest_requires_original_bearer_key_before_inference(self):
        for value in (None, "Bearer ", "Bearer invalid", f"Bearer {KEY_DIGEST}", f"Basic {KEY}",
                      [f"Bearer {KEY}", f"Bearer {KEY}"]):
            self.assertEqual(self.post(digest=KEY_DIGEST, auth=value)[0], 401)
        self.predict.assert_not_called()
        self.assertEqual(self.post(digest=KEY_DIGEST.upper(), auth=f"Bearer {KEY}")[0], 200)
        self.predict.assert_called_once()

    def test_public_health_endpoints_do_not_use_gpu_or_expose_credentials(self):
        for route in ("/health", "/healthz"):
            status, body = self.post(b"", path=route, digest=KEY_DIGEST, method="GET")
            self.assertEqual((status, json.loads(body)), (200, {"status": "ok"}))
            self.assertEqual(self.post(b"", path=route, method="HEAD"), (200, b""))
            self.assertEqual(self.post(path=route, method="PUT")[0], 405)
        self.assertEqual(self.post(b"", method="GET", path="/healthz/secret")[0], 404)
        self.assertEqual(self.post(b"", method="GET")[0], 405)
        self.predict.assert_not_called()

    def test_probe_succeeds_during_active_prediction(self):
        entered, release = Event(), Event()

        def slow_predict(*_args):
            entered.set()
            release.wait(3)
            return 0.55, 0

        handler = server.make_handler(slow_predict, key_sha256=KEY_DIGEST)
        replies = []
        worker = Thread(target=lambda: replies.append(self.post(auth=f"Bearer {KEY}", handler=handler)))
        worker.start()
        try:
            self.assertTrue(entered.wait(1))
            self.assertEqual(self.post(b"", path="/health", method="GET", handler=handler)[0], 200)
            self.assertTrue(worker.is_alive())
        finally:
            release.set()
            worker.join(3)
        self.assertEqual(replies[0][0], 200)

    def test_valid_request_uses_only_title_and_abstract_and_rounds_scores(self):
        for key in (None, KEY):
            with self.subTest(authenticated=bool(key)):
                self.predict.reset_mock()
                status, payload = self.post(key=key, auth=f"Bearer {key}" if key else None)
                self.assertEqual(status, 200)
                self.assertEqual(json.loads(payload), {
                    "model": MODEL, "score": 0.36, "rawScore": -0.8,
                })
                self.predict.assert_called_once_with(PAPER["title"], PAPER["abstract"])

    def test_authorization_is_checked_before_inference(self):
        for auth in (None, "Bearer incorrect", f"Basic {KEY}"):
            with self.subTest(auth=bool(auth)):
                self.assertEqual(self.post(key=KEY, auth=auth)[0], 401)
        self.predict.assert_not_called()

    def test_rejects_invalid_transport_and_payloads_before_inference(self):
        self.assertEqual(self.post(path="/other")[0], 404)
        self.assertEqual(self.post(content_type="text/plain")[0], 415)
        self.assertEqual(self.post(length=False)[0], 411)
        self.assertEqual(self.post(b" " * 16385)[0], 413)
        duplicate = json.dumps(PAPER)[:-1] + ', "model": "ssocean/NAIP"}'
        for index, invalid in enumerate((
            b"{", duplicate.encode(), [], {"title": "missing fields"},
            {"title": PAPER["title"], "abstract": PAPER["abstract"]},
            {**PAPER, "model": "ssocean/NAIPv2"}, {**PAPER, "authors": []},
            {**PAPER, "title": 123}, {**PAPER, "abstract": "   "},
            {**PAPER, "title": "非英文标题"}, {**PAPER, "abstract": "a" * 8000},
        )):
            with self.subTest(index=index):
                self.assertEqual(self.post(invalid)[0], 400)
        self.predict.assert_not_called()

    def test_prediction_errors_and_bad_outputs_are_redacted(self):
        self.predict.side_effect = RuntimeError("private details " + PAPER["title"] + KEY)
        self.assertEqual(self.post()[0], 500)
        self.predict.side_effect = None
        for scores in ((-0.1, 0), (1.1, 1), (math.nan, 0), (0.2, math.inf)):
            with self.subTest(scores=scores):
                self.predict.return_value = scores
                self.assertEqual(self.post()[0], 500)

    def test_v1_sigmoid_offset_and_saturation(self):
        for raw, expected in ((0, 0.55), (math.log(3), 0.8), (-0.8, 0.36), (1000, 1), (-1000, 0.05)):
            with self.subTest(raw=raw):
                self.assertEqual(server.scores_from_logit(raw), (expected, round(raw, 4)))
        for invalid in (math.nan, math.inf, -math.inf):
            with self.assertRaises(ValueError):
                server.scores_from_logit(invalid)


if __name__ == "__main__":
    unittest.main()
