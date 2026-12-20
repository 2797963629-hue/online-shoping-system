"""Offline release contract for the isolated Compose deployment."""
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]


class ReleaseContract(unittest.TestCase):
    def test_schema_and_opt_in_protection(self):
        compose = (ROOT / "compose.yaml").read_text(encoding="utf8")
        check = compose.split("healthcheck:", 1)[1].split("interval:", 1)[0]
        self.assertIn("support_message", check)
        self.assertRegex(check, r"SELECT description,\s*specifications FROM product LIMIT 0")
        self.assertIn("SHOP_GUARD_ENABLED:", compose)
        self.assertIn("GOUGO_GUARD_ENABLED:-false", compose)

    def test_app_grants_and_local_port(self):
        grants = (ROOT / "deploy" / "02_app_grants.sql").read_text(encoding="utf8")
        actual = {}
        for line in grants.splitlines():
            if not line or line.startswith(("--", "REVOKE ")):
                continue
            match = re.fullmatch(r"GRANT ([A-Z, ]+) ON shopping_lab\.([a-z_*]+) TO 'gougo'@'%';", line)
            self.assertIsNotNone(match, line)
            self.assertNotIn(match[2], actual)
            actual[match[2]] = match[1].replace(", ", "、")
        expected = {"*": "SELECT、LOCK TABLES"}
        doc = (ROOT / "database" / "README.md").read_text(encoding="utf8")
        for privileges, tables in re.findall(r"^\| (INSERT[^|]*) \| (.+) \|$", doc, re.MULTILINE):
            for table in re.findall(r"`(\w+)`", tables):
                expected[table] = privileges
        self.assertEqual(len(expected), 23)
        self.assertEqual(actual, expected)
        compose = (ROOT / "compose.yaml").read_text(encoding="utf8")
        self.assertIn('127.0.0.1:${GOUGO_PORT:-18088}:8080', compose)
        self.assertNotIn("ports:", compose.split("  app:",1)[0])
