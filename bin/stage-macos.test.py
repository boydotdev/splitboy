"""A failed release must never publish substituted or unsigned installer bytes."""
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('stage_macos', Path(__file__).with_name('stage-macos.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class StageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.output = self.root / 'public'
        self.source = self.root / 'splitboy-v1.2.7-test-macos-arm64.pkg'
        self.source.write_bytes(b'fixture' * 200000)
        self.manifest = {'filename': self.source.name, 'sha256': hashlib.sha256(self.source.read_bytes()).hexdigest(),
                         'size': self.source.stat().st_size, 'notarized': True,
                         'signing': 'developer-id', 'architecture': 'arm64', 'teamId': 'H33S8U759C',
                         'version': '1.2.7', 'minimumSystemVersion': '14.0', 'releaseNotes': 'Faster startup.'}

    def stage(self):
        path = self.root / 'manifest.json'
        path.write_text(json.dumps(self.manifest))
        module.stage(path, self.root, self.output)

    def test_verified_multichunk_copy_and_metadata(self):
        self.stage()
        self.assertEqual((self.output / 'splitboy-latest.pkg').read_bytes(), self.source.read_bytes())
        self.assertEqual(json.loads((self.output / 'splitboy-mac.json').read_text()), self.manifest)
        self.assertEqual(json.loads((self.root / 'update/macos.json').read_text()), {
            'version': '1.2.7', 'minimumSystemVersion': '14.0', 'releaseNotes': 'Faster startup.',
            'downloadUrl': '/update/macos.pkg', 'sha256': self.manifest['sha256'], 'size': self.manifest['size'],
        })

    def test_changed_bytes_preserve_previous_download(self):
        self.stage()
        before = (self.output / 'splitboy-latest.pkg').read_bytes()
        self.source.write_bytes(b'changed')
        with self.assertRaises(ValueError): self.stage()
        self.assertEqual((self.output / 'splitboy-latest.pkg').read_bytes(), before)
        self.assertEqual(json.loads((self.root / 'update/macos.json').read_text())['sha256'], self.manifest['sha256'])

    def test_invalid_update_metadata_rejected_before_publishing(self):
        for name, value in [('version', '1.2.7-beta'), ('minimumSystemVersion', 14.0), ('releaseNotes', ['invalid'])]:
            with self.subTest(name=name):
                previous = self.manifest[name]
                self.manifest[name] = value
                with self.assertRaises(ValueError):
                    self.stage()
                self.assertFalse(self.output.exists())
                self.manifest[name] = previous

    def test_unsigned_release_rejected(self):
        self.manifest['notarized'] = False
        with self.assertRaises(ValueError): self.stage()
        self.assertFalse(self.output.exists())

    def test_path_traversal_and_symlink_rejected(self):
        self.manifest['filename'] = '../' + self.source.name
        with self.assertRaises(ValueError): self.stage()
        self.manifest['filename'] = self.source.name
        saved = self.root / 'saved.pkg'
        self.source.rename(saved)
        self.source.symlink_to(saved)
        with self.assertRaises(ValueError): self.stage()


if __name__ == '__main__': unittest.main()
