"""双机压测每台 Linux 主机各运行一份。仅报告状态，由外部协调联停。

每轮使用新路径。ready-file 在首个健康样本后创建，每秒更新 mtime。
正常收尾发送 SIGTERM，异常时创建 stop-file，fault-file 由外部探针报错时创建。
"""
import argparse
import json
import os
from pathlib import Path
import signal
import sys
import time


PROC = Path('/proc')


def available_kib():
    for line in (PROC / 'meminfo').read_text(encoding='ascii').splitlines():
        if line.startswith('MemAvailable:'):
            _, value, unit = line.split()
            if unit == 'kB' and value.isdecimal():
                return int(value)
    raise ValueError


def cpu_snapshot():
    rows = (PROC / 'stat').read_text(encoding='ascii').splitlines()
    name, *values = rows[0].split()
    cpus = sum(row.startswith('cpu') and row[3:4].isdigit() for row in rows)
    # guest、guest_nice 已计入 user、nice，不能再次累加。
    fields = list(map(int, values[:8]))
    if name != 'cpu' or not cpus or len(fields) != 8 or min(fields) < 0:
        raise ValueError
    return cpus, sum(fields), fields[3] + fields[4], fields[7]


def ssh_start(pid):
    # 与预检共用同一个前台 SSH。连接失活靠 SSH keepalive 退出，PID 复用靠启动时刻识别。
    try:
        row = (PROC / str(pid) / 'stat').read_text(encoding='ascii')
        name, fields = row.rsplit(')', 1)
        fields = fields.split()
        if name == f'{pid} (ssh' and fields[0] in ('S', 'R', 'D'):
            return int(fields[19])
    except (OSError, ValueError, IndexError):
        pass
    return None


class Summary:
    def __init__(self):
        self.samples = 0
        self.minimum = self.previous = self.peak = None
        self.total = self.busy = self.steal = 0

    def sample(self):
        available = available_kib()
        current = cpu_snapshot()
        if self.previous:
            cpus, total, idle, steal = current
            delta = total - self.previous[1]
            busy = delta - (idle - self.previous[2])
            stolen = steal - self.previous[3]
            if cpus != self.previous[0] or delta <= 0 or not 0 <= stolen <= busy <= delta:
                raise ValueError
            self.total += delta
            self.busy += busy
            self.steal += stolen
            self.peak = max(self.peak or 0, 100 * busy / delta)
        self.previous = current
        self.samples += 1
        self.minimum = min(self.minimum, available) if self.minimum is not None else available
        return available

    def report(self, reason, *, ssh_monitored):
        return dict(ok=reason == 'terminated', reason=reason, samples=self.samples,
                    sshMonitored=ssh_monitored,
                    minAvailableMiB=self.minimum / 1024 if self.samples else None,
                    logicalCpus=self.previous[0] if self.previous else None,
                    avgCpuBusyPct=round(100 * self.busy / self.total, 2) if self.total else None,
                    peakCpuBusyPct=round(self.peak, 2) if self.total else None,
                    avgCpuStealPct=round(100 * self.steal / self.total, 2) if self.total else None)


def monitor(args, summary, signals):
    if args.ready_file.exists() or args.stop_file.exists():
        return 'stale-marker'
    started = last = time.monotonic()
    token = None
    while True:
        now = time.monotonic()
        if now - last > 3:
            return 'monitor-stalled'
        # Python 在信号处理完成后继续 sleep。用接收时刻判断最后一秒的正常收尾。
        if signals.get(signal.SIGTERM, now) - started >= args.seconds:
            return 'timeout'
        if args.stop_file.exists() or (args.fault_file and args.fault_file.exists()):
            return 'monitor-fault'
        if args.ssh_pid is not None:
            current = ssh_start(args.ssh_pid)
            if current is None or (token is not None and token != current):
                return 'tunnel-lost'
            token = current
        if summary.sample() < 320 * 1024:
            return 'low-memory'
        if summary.samples > 1:
            os.utime(args.ready_file, follow_symlinks=os.utime not in os.supports_follow_symlinks)
        if signals:
            return 'terminated' if set(signals) == {signal.SIGTERM} else 'interrupted'
        if summary.samples == 1:
            args.ready_file.touch(exist_ok=False)
        last = now
        time.sleep(max(0, 1 - (time.monotonic() - now)))


def mark_stop(path, reason):
    try:
        with path.open('x', encoding='ascii') as marker:
            marker.write(reason + '\n')
    except FileExistsError:
        pass
    except OSError:
        print('stop-file-error', file=sys.stderr)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--stop-file', type=Path, required=True)
    parser.add_argument('--ready-file', type=Path, required=True)
    parser.add_argument('--seconds', type=int, required=True)
    parser.add_argument('--ssh-pid', type=int)
    parser.add_argument('--fault-file', type=Path)
    args = parser.parse_args(argv)
    if args.seconds < 1 or (args.ssh_pid is not None and args.ssh_pid < 1):
        parser.error('保护时长与 SSH 进程号必须是正数')
    paths = [args.output, args.stop_file, args.ready_file]
    if args.fault_file:
        paths.append(args.fault_file)
    if len(set(paths)) != len(paths):
        parser.error('各输出和标志文件需使用独立路径')
    summary = Summary()
    signals = {}

    def received(number, _):
        signals.setdefault(number, time.monotonic())

    watched = [signal.SIGTERM, signal.SIGINT]
    if hasattr(signal, 'SIGHUP'):
        watched.append(signal.SIGHUP)
    previous = {sig: signal.signal(sig, received) for sig in watched}
    try:
        with args.output.open('x', encoding='ascii') as output:
            try:
                reason = monitor(args, summary, signals)
            except (OSError, ValueError, IndexError):
                reason = 'sample-error'
            report = summary.report(reason, ssh_monitored=args.ssh_pid is not None)
            if not report['ok']:
                mark_stop(args.stop_file, reason)
            print(json.dumps(report), file=output)
        return 0 if report['ok'] else 1
    except OSError:
        mark_stop(args.stop_file, 'output-error')
        return 1
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


if __name__ == '__main__':
    sys.exit(main())
