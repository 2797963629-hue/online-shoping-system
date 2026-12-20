"""Check limits in the isolated two-node deployment, in addition to live CI."""
from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[2]


class Deployment(unittest.TestCase):
    def test_sessions_do_not_share_eviction_or_published_ports(self):
        compose = (ROOT / 'compose.cluster.yaml').read_text(encoding='utf8')
        session = compose.split('  sessions:\n', 1)[1].split('\n  app:', 1)[0]
        self.assertNotIn('ports:', session)
        self.assertIn('--maxmemory-policy noeviction', session)
        self.assertIn('GOUGO_SESSION_PASSWORD:?', session)
        self.assertNotIn('GOUGO_REDIS_PASSWORD', compose)
        self.assertIn('SHOP_CATALOG_CACHE_MODE: "off"', compose)
        self.assertIn('SHOP_CATALOG_CACHE_ENABLED: "false"', compose)
        self.assertIn('SHOP_CLUSTER_ENABLED: "true"', compose)
        self.assertIn('SHOP_CLUSTER_HOST: sessions', compose)
        self.assertEqual(compose.count('- "127.0.0.1:'), 2)
        self.assertEqual(compose.count('<<: *node'), 2)
        self.assertIn('GET /api/me HTTP/1.0', compose)
        self.assertIn("HTTP/*' 401 '", compose)

    def test_gateway_does_not_buffer_streams_or_retry_writes(self):
        proxy = (ROOT / 'deploy/cluster.conf').read_text(encoding='utf8')
        for server in ['app', 'peer']:
            self.assertIn('server ' + server + ':8080 resolve', proxy)
        self.assertNotIn('ip_hash', proxy)
        self.assertNotIn('non_idempotent', proxy)
        self.assertIn('proxy_buffering off;', proxy)
        self.assertIn('proxy_http_version 1.1;', proxy)
        self.assertIn('proxy_set_header Connection "";', proxy)
        self.assertIn('proxy_cache off;', proxy)
        self.assertIn('proxy_connect_timeout 500ms;', proxy)
        self.assertIn('error_page 418 = @write;', proxy)
        self.assertIn('if ($request_method !~ ^(GET|HEAD)$)', proxy)
        self.assertRegex(proxy, r'location @write\s*\{[^}]*proxy_next_upstream off;')
        self.assertNotRegex(proxy, re.compile(r'\$(?:request_uri|args|http_cookie|request)\b'))
