"""仅用于新启动的隔离实例，开启 shop.guard 并将登录、注册每分钟预算均设为 2。"""
import argparse
from http.client import HTTPConnection


def verify(port):
    # 空对象会在校验阶段失败，不需要账号，也不会创建用户。
    for path, initial in (("/api/session", 401), ("/api/accounts", 400)):
        for attempt in range(1, 5):
            connection = HTTPConnection("127.0.0.1", port, timeout=10)
            try:
                peer = f"192.0.2.{attempt}"
                connection.request("POST", path, b"{}", {
                    "Content-Type": "application/json",
                    "X-Forwarded-For": peer,
                    "Forwarded": f"for={peer}",
                })
                response = connection.getresponse()
                response.read()
                expected = initial if attempt <= 2 else 429
                assert response.status == expected, (path, attempt, expected, response.status)
                if expected == 429:
                    retry = response.getheader("Retry-After", "")
                    assert retry.isascii() and retry.isdecimal() and 1 <= int(retry) <= 60, path
                    assert response.getheader("Cache-Control") == "no-store", path
            finally:
                connection.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    verify(parser.parse_args().port)
    print("登录和注册独立预算、429 响应及转发头隔离验证通过。")
