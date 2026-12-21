import unittest
from stream_startup import stack, open_streams


class FirstStreams(unittest.TestCase):
    def test_exception_only(self):
        self.assertEqual(stack("app-1 | java.lang.IllegalStateException: secrets\n"
                               "app-1 |   at example.Dummy.method(Dummy.java:99)\n"
                               "app-1 |   at org.springframework.web.SomeType.method(SomeType.java:44)\n"
                               "app-1 | Caused by: java.io.IOException: cookie\n"),
                         ['java.lang.IllegalStateException', 'org.springframework.web.SomeType.method:44',
                          'java.io.IOException'])

    def test_first_failure_stops_without_retry(self):
        from unittest.mock import Mock
        from contextlib import nullcontext
        open_one = Mock(side_effect=[nullcontext(), ValueError()])
        with self.assertRaises(ValueError):
            open_streams([1, 2], open_one)
        self.assertEqual(open_one.call_count, 2)
