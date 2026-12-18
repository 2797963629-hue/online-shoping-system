"""通过本机 HTTP 接口进行集成验收，会在所连接的数据库写入演示数据。"""
import argparse
from pathlib import Path
import subprocess
import sys


# Measure the rolling counters before other suites leave requests or open streams in the window.
SUITES = ("operations", "multi_shop", "inventory", "checkout", "fulfillment", "concurrent_purchase", "admin", "returns",
          "overview", "events", "conversations", "merchant_page", "batch_checkout", "catalog_page",
          "cache_access", "storefront", "merchant_products")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True, help="连接独立测试库的 Spring Boot 端口")
    parser.add_argument("--suite", choices=SUITES, help="仅运行指定场景，默认全部执行")
    parser.add_argument("--wait-expiry", action="store_true", help="履约场景额外等待约 15 分钟验证自然超时")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("端口必须在 1 到 65535 之间")
    if args.wait_expiry and args.suite not in (None, "fulfillment"):
        parser.error("--wait-expiry 仅适用于履约场景")
    if not __debug__:
        parser.error("验收依赖 assert，请关闭 Python 优化模式")
    selected = (args.suite,) if args.suite else SUITES
    folder = Path(__file__).resolve().parent / "integration"
    for suite in selected:
        print(f"\n运行 {suite}，目标为 127.0.0.1:{args.port}", flush=True)
        command = [sys.executable, "-B", str(folder / f"test_{suite}.py"), "--port", str(args.port)]
        if suite == "fulfillment" and args.wait_expiry:
            command.append("--wait-expiry")
        result = subprocess.run(command)
        if result.returncode:
            raise SystemExit(f"{suite} 验收失败，后续场景未执行")
    print(f"\n{len(selected)} 组验收全部通过。")


if __name__ == "__main__":
    main()
