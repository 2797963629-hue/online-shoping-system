import unittest
from unittest.mock import patch

import cluster_failover as verify


class Failover(unittest.TestCase):
    def test_loopback_ports_are_distinct(self):
        for ports in [(18212, 18212, 18412), (80, 18312, 18412), (8080, 18312, 18412)]:
            with self.assertRaises(ValueError):
                verify.check_ports(*ports, True)
        with self.assertRaises(ValueError):
            verify.check_ports(18212, 18312, 18412, False)

    @patch('builtins.input', return_value='unexpected')
    def test_requires_matching_signal(self, _):
        with self.assertRaises(ValueError):
            verify.barrier('app-down')

    def test_missing_503_is_not_a_success(self):
        pending = [18212, 18312]

        def fake(port, path, cookie=None, login=False):
            if path == '/products/categories':
                if pending and pending[0] == port:
                    pending.pop(0)
                    raise ConnectionRefusedError
                return 200, [], None
            return 200, {'userId': 1}, 'session'

        with patch.object(verify, 'request', side_effect=fake), patch.object(verify, 'barrier'), patch('time.sleep'):
            with self.assertRaises(ValueError):
                verify.run(18212, 18312, 18412)
        self.assertFalse(pending)
