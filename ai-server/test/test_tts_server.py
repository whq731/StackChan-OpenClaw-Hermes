"""Offline checks for tools/tts_server.py. Run from ai-server with python -m unittest discover -s test."""

import asyncio
import io
import sys
import tempfile
import unittest
import wave
from contextlib import redirect_stderr
from http.client import HTTPConnection
from http.server import HTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import Mock, patch

from tools import tts_server as tts


class UpstreamDenied(Exception):
    status = 403


class SpeechTests(unittest.TestCase):
    def setUp(self):
        self.engine = tts.SpeechSynthesizer()
        self.enterContext(patch.object(tts.os, "access", return_value=True))
        self.logs = self.enterContext(redirect_stderr(io.StringIO()))

    @patch.object(tts, "synthesize_edge")
    @patch.object(tts, "synthesize_macos", return_value=b"offline")
    def test_offline_bypasses_edge_even_when_available(self, local, edge):
        self.assertEqual(self.engine.synthesize("模拟盘", offline=True), ("macos", b"offline"))
        local.side_effect = OSError("no local voice")
        with self.assertRaises(OSError):
            self.engine.synthesize("模拟盘", offline=True)
        edge.assert_not_called()

    @patch.object(tts, "monotonic")
    @patch.object(tts, "synthesize_edge")
    @patch.object(tts, "synthesize_macos", return_value=b"local")
    def test_denied_then_skip_edge_during_cooldown_and_recover(self, local, edge, clock):
        clock.return_value = 10
        edge.side_effect = [UpstreamDenied("token=private"), b"recovered"]
        self.assertEqual(self.engine.synthesize("你好 StackChan"), ("macos", b"local"))
        self.assertEqual(edge.await_args.args[1], tts.DEFAULT_VOICE)
        self.assertEqual(local.call_args.args[1], "Tingting")
        self.assertIn("403", self.logs.getvalue())
        self.assertNotIn("private", self.logs.getvalue())

        clock.return_value += tts.EDGE_COOLDOWN - 1
        self.assertEqual(self.engine.synthesize("Hello"), ("macos", b"local"))
        self.assertEqual(local.call_args.args[1], "Samantha")
        self.assertEqual(edge.await_count, 1)

        clock.return_value += 1
        self.assertEqual(self.engine.synthesize("Welcome back"), ("edge", b"recovered"))
        self.assertEqual(edge.await_args.args[1], tts.ENGLISH_VOICE)
        self.assertEqual(edge.await_count, 2)

    @patch.object(tts, "EDGE_TIMEOUT", 0.02)
    @patch.object(tts, "synthesize_macos", return_value=b"local")
    def test_hung_request_is_cancelled_before_fallback(self, local):
        async def hang(_path):
            await asyncio.sleep(5)

        module = Mock()
        module.Communicate.return_value.save = hang
        with patch.dict(sys.modules, {"edge_tts": module}):
            self.assertEqual(self.engine.synthesize("超时"), ("macos", b"local"))
        self.assertIn("TimeoutError", self.logs.getvalue())
        local.assert_called_once()

    @patch.object(tts, "synthesize_edge")
    @patch.object(tts, "synthesize_macos", side_effect=OSError("local failure"))
    def test_failed_local_voice_allows_immediate_edge_retry(self, local, edge):
        edge.side_effect = [TimeoutError(), b"edge"]
        with self.assertRaises(OSError):
            self.engine.synthesize("测试")
        self.assertEqual(self.engine.synthesize("重试"), ("edge", b"edge"))

    def test_rejects_silent_and_wrong_rate_wav(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "voice.wav"
            for rate, pcm in [(24000, bytes(100)), (16000, b"\x10\x00" * 50)]:
                with wave.open(str(path), "wb") as wav:
                    wav.setparams((1, 2, rate, 0, "NONE", ""))
                    wav.writeframes(pcm)
                with self.assertRaises(ValueError):
                    tts.read_wav(path)

    def test_http_failure_never_returns_upstream_url_or_text(self):
        with patch.object(tts.TtsHandler, "synthesizer") as engine:
            engine.synthesize.side_effect = UpstreamDenied("token=private")
            with HTTPServer(("127.0.0.1", 0), tts.TtsHandler) as server:
                server.timeout = 2
                worker = Thread(target=server.handle_request)
                worker.start()
                client = HTTPConnection(*server.server_address, timeout=2)
                try:
                    client.request("POST", "/", body=b"confidential")
                    response = client.getresponse()
                    self.assertEqual(response.status, 503)
                    output = response.read().decode() + self.logs.getvalue()
                    self.assertNotIn("private", output)
                    self.assertNotIn("confidential", output)
                finally:
                    client.close()
                    worker.join()


if __name__ == "__main__":
    unittest.main()
