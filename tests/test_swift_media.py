"""Exercise AVFoundation, Vision and installed on-device speech with synthetic media."""
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import tempfile
import unittest
import wave

PROJECT = Path(__file__).resolve().parents[1]


class MediaTests(unittest.TestCase):
    def assert_speech_unavailable(self, audio, out, locale):
        self.assertEqual(audio["status"], "unavailable", audio)
        self.assertEqual(audio["locale"], locale)
        self.assertFalse((out / "transcript.tsv").exists())
        sdk = subprocess.check_output(["xcrun", "--show-sdk-version"], text=True)
        if int(sdk.split(".")[0]) < 26:
            self.assertEqual(audio["reason"], "speech_sdk_unsupported")
        elif int(platform.mac_ver()[0].split(".")[0]) < 26:
            self.assertEqual(audio["reason"], "speech_os_unsupported")
        else:
            reasons = {"speech_not_available", "speech_locale_unsupported"}
            if locale == "zh_CN":
                reasons.add("speech_model_not_installed")
            self.assertIn(audio["reason"], reasons)

    def test_speech_unavailable(self):
        # A real audio track and an unsupported locale need no voice, model or ffmpeg.
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp).resolve()
            source, out = directory / "sample.wav", directory / "analysis"
            with wave.open(str(source), "wb") as audio:
                audio.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
                audio.writeframes(bytes(32000))
            command = [PROJECT / "shiyan", "douyin", "analyze", source, out, "2", "zz_ZZ"]
            env = dict(os.environ, SHIYAN_HOME=str(directory / "library"))
            result = json.loads(subprocess.check_output(command, env=env, timeout=90))
            self.assertEqual(result, json.loads((out / "status.json").read_text()))
            self.assertEqual(result["visual"]["status"], "no_video_track")
            print(json.dumps(result["audio"]))
            self.assert_speech_unavailable(result["audio"], out, "zz_ZZ")

    def test_local_av(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp).resolve()
            env = dict(PATH=os.environ["PATH"], TMPDIR=str(directory),
                       SHIYAN_HOME=str(directory / "library"))
            speech = directory / "voice.aiff"
            video = directory / "test.mp4"
            out = directory / "analysis"
            subprocess.run(["say", "-v", "Tingting", "-o", speech,
                            "大家好，今天我们一起学习如何记录天气变化。现在是下午三点，天空晴朗。"],
                           env=env, check=True, timeout=30)
            subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
                            "testsrc2=size=640x360:rate=25", "-i", speech, "-shortest",
                            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", video],
                           env=env, check=True, timeout=60)
            command = [PROJECT / "shiyan", "douyin", "analyze", video, out, "2", "zh_CN"]
            result = json.loads(subprocess.check_output(command, env=env, timeout=180))
            self.assertEqual(result, json.loads((out / "status.json").read_text()))
            self.assertEqual(result["input_sha256"], hashlib.sha256(video.read_bytes()).hexdigest())
            visual, audio = result["visual"], result["audio"]
            self.assertEqual(visual["status"], "ok", visual)
            self.assertEqual(visual["missing_frames"], 0)
            self.assertEqual(visual["ocr_failed"], 0)
            self.assertGreater(visual["frames"], 1)
            self.assertGreater(visual["sheets"], 0)
            self.assertEqual(len(list(out.glob("frames-*.jpg"))), visual["sheets"])
            self.assertIsInstance(json.loads((out / "ocr.json").read_text()), list)
            retry = subprocess.run(command, env=env, capture_output=True, text=True, timeout=60)
            self.assertNotEqual(retry.returncode, 0)
            self.assertIn("输出目录须为空", retry.stderr)
            self.assertEqual(result, json.loads((out / "status.json").read_text()))

            if audio["status"] == "unavailable":
                self.assert_speech_unavailable(audio, out, "zh_CN")
                self.skipTest("Speech capability unavailable: " + audio["reason"])
            self.assertEqual(audio["status"], "ok", audio)
            self.assertAlmostEqual(audio["decoded_seconds"], result["duration_seconds"], delta=0.2)
            lines = (out / "transcript.tsv").read_text().splitlines()
            self.assertEqual(len(lines) - 1, audio["segments"])
            self.assertIn("天气", "".join(lines))
            print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    unittest.main()
