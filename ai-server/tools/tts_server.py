#!/usr/bin/env python3
"""Loopback UTF-8 text to 24 kHz mono WAV, with offline macOS failover."""

import asyncio
import os
import subprocess
import sys
import tempfile
import wave
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from time import monotonic

DEFAULT_VOICE = os.environ.get("TTS_VOICE", "zh-CN-XiaoxiaoNeural")
ENGLISH_VOICE = os.environ.get("TTS_FALLBACK_VOICE", "en-GB-LibbyNeural")
TTS_RATE = os.environ.get("TTS_RATE", "+0%")
# Keep the combined worst case below the bridge's 20 s per-request timeout.
EDGE_TIMEOUT = 7
EDGE_COOLDOWN = 60
SAY = "/usr/bin/say"


def is_mostly_ascii(text: str) -> bool:
    return not any('\u2e80' <= ch <= '\u9fff' or '\uf900' <= ch <= '\ufaff' for ch in text)


def read_wav(path: Path) -> bytes:
    with wave.open(str(path), "rb") as wav:
        if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, 24000):
            raise ValueError("Unexpected WAV format")
        pcm = wav.readframes(wav.getnframes())
        if len(pcm) != wav.getnframes() * 2 or not any(pcm):
            raise ValueError("Empty or truncated speech")
    return path.read_bytes()


async def synthesize_edge(text: str, voice: str, directory: Path) -> bytes:
    import edge_tts

    mp3 = directory / "edge.mp3"
    wav = directory / "edge.wav"
    # The bridge also retries failures. Prefer a local voice to repeated network waits.
    request = edge_tts.Communicate(text, voice, rate=TTS_RATE, max_retries=0)
    await asyncio.wait_for(request.save(str(mp3)), timeout=EDGE_TIMEOUT)
    subprocess.run(
        ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", mp3,
         "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", wav],
        check=True, capture_output=True, timeout=3,
    )
    return read_wav(wav)


def synthesize_macos(text: str, voice: str, directory: Path) -> bytes:
    # Render to a file only. Playback and device muting belong to the bridge.
    wav = directory / "local.wav"
    subprocess.run(
        [SAY, "-v", voice, "-o", wav, "--file-format=WAVE",
         "--data-format=LEI16@24000", "--channels=1", "-f", "-"],
        input=text.encode("utf-8"), check=True, capture_output=True, timeout=7,
    )
    return read_wav(wav)


class SpeechSynthesizer:
    """HTTPServer handles one request at a time, so successive segments share a cooldown."""

    def __init__(self):
        self.retry_edge_at = 0.0

    def synthesize(self, text: str, *, offline: bool = False) -> tuple[str, bytes]:
        english = is_mostly_ascii(text)
        with tempfile.TemporaryDirectory(prefix="stackchan-tts-") as tmp:
            directory = Path(tmp)
            if not offline and monotonic() >= self.retry_edge_at:
                try:
                    voice = ENGLISH_VOICE if english else DEFAULT_VOICE
                    return "edge", asyncio.run(synthesize_edge(text, voice, directory))
                except Exception as exc:
                    # Exception strings can contain the authenticated WebSocket URL.
                    print(f"[TTS] edge failed: {type(exc).__name__} status={getattr(exc, 'status', None)}",
                          file=sys.stderr)
                    if not os.access(SAY, os.X_OK):
                        raise
                    self.retry_edge_at = monotonic() + EDGE_COOLDOWN

            try:
                voice = "Samantha" if english else "Tingting"
                return "macos", synthesize_macos(text, voice, directory)
            except Exception:
                # Do not stick to a broken local voice for the entire cooldown.
                self.retry_edge_at = 0.0
                raise


class TtsHandler(BaseHTTPRequestHandler):
    synthesizer = SpeechSynthesizer()

    def do_POST(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if size <= 0 or size > 65536:
                raise ValueError
            text = self.rfile.read(size).decode("utf-8").strip()
            if not text:
                raise ValueError
        except ValueError:
            self.send_error(400, "Expected nonempty UTF-8 text up to 64 KiB")
            return

        start = monotonic()
        try:
            provider, wav = self.synthesizer.synthesize(
                text, offline=self.headers.get("X-TTS-Offline") == "1"
            )
        except Exception as exc:
            print(f"[TTS] failed: {type(exc).__name__}", file=sys.stderr)
            self.send_error(503, "Speech synthesis unavailable")
            return

        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Content-Length", str(len(wav)))
        self.send_header("X-TTS-Provider", provider)
        self.end_headers()
        self.wfile.write(wav)
        print(f"[TTS] OK provider={provider} chars={len(text)} bytes={len(wav)} "
              f"elapsed={monotonic() - start:.2f}s", file=sys.stderr)

    def log_message(self, format, *args):
        pass


if __name__ == "__main__":
    port = int(os.environ.get("TTS_PORT", "18002"))
    print(f"[TTS] listening on 127.0.0.1:{port} voice={DEFAULT_VOICE} rate={TTS_RATE}", file=sys.stderr)
    HTTPServer(("127.0.0.1", port), TtsHandler).serve_forever()
