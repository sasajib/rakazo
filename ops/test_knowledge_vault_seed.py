"""Offline test of ops/knowledge-vault-seed.py with a fake Rpc (no browser, no live stack)."""
import importlib.util
import os
import sys
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))


class FakeRpc:
    calls = []
    skills = []
    pinned = []

    def __init__(self, page=None):
        pass

    def call(self, path, payload):
        FakeRpc.calls.append((path, payload))
        if path == "agentSkills/list":
            return {"status": 200, "text": "", "json": FakeRpc.skills}
        if path == "agentSkills/pinned":
            return {"status": 200, "text": "", "json": {"skillIds": FakeRpc.pinned}}
        if path == "agentSkills/create":
            FakeRpc.skills.append({"id": "s1", "name": "knowledge-vault"})
            return {"status": 200, "text": "", "json": {"id": "s1"}}
        if path == "agentSkills/update":
            return {"status": 200, "text": "", "json": {"id": payload["skillId"]}}
        if path == "agentSkills/pin":
            if payload["skillId"] not in FakeRpc.pinned:
                FakeRpc.pinned.append(payload["skillId"])
            return {"status": 200, "text": "", "json": {"skillIds": FakeRpc.pinned}}
        raise AssertionError(path)

    def close(self):
        pass


def load_seed():
    sys.modules["rakazo_rpc"] = types.SimpleNamespace(Rpc=FakeRpc)
    spec = importlib.util.spec_from_file_location("seed", os.path.join(HERE, "knowledge-vault-seed.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class SeedTest(unittest.TestCase):
    def setUp(self):
        FakeRpc.calls, FakeRpc.skills, FakeRpc.pinned = [], [], []

    def test_dry_run_writes_nothing(self):
        load_seed().main(False)
        self.assertEqual([c[0] for c in FakeRpc.calls], ["agentSkills/list", "agentSkills/pinned"])

    def test_apply_creates_once_then_updates_and_pins(self):
        seed = load_seed()
        seed.main(True)
        seed.main(True)
        paths = [c[0] for c in FakeRpc.calls]
        self.assertEqual(paths.count("agentSkills/create"), 1)
        self.assertEqual(paths.count("agentSkills/update"), 1)
        self.assertEqual(FakeRpc.pinned, ["s1"])
        created = [c[1] for c in FakeRpc.calls if c[0] == "agentSkills/create"][0]
        self.assertTrue(created["content"].startswith("---\nname: knowledge-vault\n"))


if __name__ == "__main__":
    unittest.main()
