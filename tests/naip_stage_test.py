"""Offline tests of the CPU to GPU NAIP package transfer."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

path = Path(__file__).resolve().parents[1] / "tools" / "naip-api" / "prepare.py"
spec = importlib.util.spec_from_file_location("prepare", path)
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)


class StageTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.dest = self.root / 'adapter_model.safetensors'
        self.part = self.dest.with_name(self.dest.name + '.incomplete')
        header = json.dumps({'a':{'data_offsets':[0, 4]}}).encode()
        self.file = len(header).to_bytes(8, 'little') + header + b'data'
        self.digest = hashlib.sha256(self.file).hexdigest()

    def download(self, body, status=200, start=0):
        stream = io.BytesIO(body)
        stream.status = status
        stream.headers = {'Content-Length':str(len(body))}
        if status == 206:
            stream.headers['Content-Range'] = 'bytes %d-%d/%d' % (start, len(self.file)-1, len(self.file))
        with patch.object(prepare, 'urlopen', return_value=stream) as fetch:
            prepare.fetch_file('https://example.org', self.dest, self.digest, float('inf'))
            req = fetch.call_args.args[0]
            self.assertIn(prepare.REVISION, req.full_url)
            self.assertIsNone(req.get_header('Authorization'))
            return req.get_header('Range')

    def test_resume_and_restart_if_server_ignores_range(self):
        for partial in (True, False):
            self.part.write_bytes(self.file[:10])
            header = self.download(self.file[10:], 206, 10) if partial else self.download(self.file)
            self.assertEqual(header, 'bytes=10-')
            self.assertEqual(self.dest.read_bytes(), self.file)
            self.assertFalse(self.part.exists())
            self.dest.unlink()

    def test_reject_wrong_range_or_mismatched_file(self):
        self.part.write_bytes(self.file[:10])
        with self.assertRaises(ValueError):
            self.download(self.file[11:], 206, 11)
        self.assertEqual(self.part.read_bytes(), self.file[:10])
        for body in (b'<html>test</html>', self.file[:-1], self.file[:-1] + b'X'):
            with self.assertRaises(ValueError):
                self.download(body)
            self.assertFalse(self.dest.exists())
            self.assertFalse(self.part.exists())

    def test_ranges_preserve_prefix_and_validate_final_hash(self):
        def respond(req, timeout):
            begin, end = map(int,req.get_header('Range').split('=')[1].split('-'))
            self.assertGreaterEqual(begin, 5)
            buf = io.BytesIO(self.file[begin:end+1])
            buf.status = 206
            buf.headers = {'Content-Range':'bytes %d-%d/%d' % (begin, end, len(self.file))}
            return buf
        with patch.object(prepare, 'urlopen', side_effect=respond):
            self.part.write_bytes(self.file[:5])
            prepare.fetch_ranges(self.dest, self.digest, float('inf'), block=6, workers=3)
            self.assertEqual(self.dest.read_bytes(), self.file)
            self.dest.unlink()
            self.part.write_bytes(b'wrong')
            with self.assertRaises(ValueError):
                prepare.fetch_ranges(self.dest, self.digest, float('inf'), block=6, workers=3)
            self.assertFalse(self.dest.exists())

    def test_no_install_before_verification(self):
        directory = self.root / 'wheels'
        directory.mkdir()
        names = ['test-%d.whl' % n for n in range(len(prepare.PACKAGES))]
        for name in names:
            (directory / name).write_bytes(name.encode())
        version = '%d.%d' % sys.version_info[:2]
        manifest = dict(packages=prepare.PACKAGES, targets={version:names},
                        hashes={n:prepare.digest(directory / n) for n in names})
        (self.root/'wheels.json').write_text(json.dumps(manifest))
        with patch.object(prepare, 'VERSIONS', (version,)), patch.object(prepare, 'pip') as pip:
            prepare.check_wheels(self.root, self.root / 'overlay')
            self.assertIn('--no-index', pip.call_args.args[1])
            (directory / names[-1]).write_bytes(b'changed')
            with self.assertRaises(ValueError):
                prepare.check_wheels(self.root, self.root / 'overlay')
            pip.assert_called_once()


if __name__ == "__main__":
    unittest.main()
