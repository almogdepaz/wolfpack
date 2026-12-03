"""One-shot observer. Inherit the shard's stdio and exit status; never wrap npm."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time


def emit(event, **fields):
    print('sdk-sample ' + json.dumps(dict(event=event, mono_ms=time.monotonic_ns() // 1000000, **fields)), flush=True)


def descendants(root):
    todo, found = [root], set()
    while todo and len(found) < 128:
        pid = todo.pop()
        if pid in found:
            continue
        found.add(pid)
        for children in Path(f'/proc/{pid}/task').glob('*/children'):
            try:
                todo.extend(map(int, children.read_text().split()))
            except (FileNotFoundError, ProcessLookupError):
                pass
    return found


def fd_pipe(proc, fd):
    try:
        target = os.readlink(proc / 'fd' / str(fd))
        return target if re.fullmatch(r'pipe:\[\d+\]', target) else None
    except (FileNotFoundError, ProcessLookupError):
        return None


def sample(shard, stage):
    rows = []
    for pid in sorted(descendants(shard)):
        proc = Path('/proc') / str(pid)
        try:
            argv = (proc / 'cmdline').read_bytes().replace(b'\0', b' ')
            if b'npm' not in argv or b'pack' not in argv or b'npm pack' not in argv and b'npm-cli.js pack' not in argv:
                continue
            # Never log argv, environment, file names or pipe contents.
            stat = (proc / 'stat').read_text().rsplit(')', 1)[1].split()
            io = dict(line.split(': ') for line in (proc / 'io').read_text().splitlines())
            rows.append(dict(pid=pid, ppid=int(stat[1]), start_ticks=int(stat[19]), state=stat[0],
                             cpu_ticks=int(stat[11])+int(stat[12]), wchan=(proc/'wchan').read_text().strip(),
                             io={k:int(io[k]) for k in ('rchar','wchar','read_bytes','write_bytes')},
                             stdout_pipe=fd_pipe(proc,1), stderr_pipe=fd_pipe(proc,2)))
        except (FileNotFoundError, ProcessLookupError):
            continue
    sizes = [p.stat().st_size for p in stage.glob('*.tgz') if p.is_file()]
    # Keep counts, not raw npm debug logs (which can contain runner/user data).
    logs = list((stage/'cache'/'_logs').glob('*-debug-*.log'))
    emit('sample', npm=rows, tgz_bytes=sizes, npm_log_bytes=[p.stat().st_size for p in logs if p.is_file()])
    return len(rows)


def main():
    tmp = Path(tempfile.gettempdir())
    existing = set(tmp.glob('wolfpack-sdk-consumer-*'))
    proc = subprocess.Popen(sys.argv[1:])
    last, samples, npm_samples = None, 0, 0
    while proc.poll() is None:
        stages = [p for p in set(tmp.glob('wolfpack-sdk-consumer-*'))-existing if not p.is_symlink() and p.is_dir()]
        if len(stages) == 1:
            if last != stages[0]:
                emit('stage-seen')
            last = stages[0]
            if samples < 600:
                try:
                    npm_samples += bool(sample(proc.pid, last))
                except (FileNotFoundError, ProcessLookupError):
                    pass  # file or process retired between observations
                samples += 1
        elif last is not None:
            emit('stage-gone')
            last = None
        time.sleep(.075)
    if last is not None:
        emit('stage-present-at-shard-exit', exists=last.is_dir())
    emit('shard-exit', status=proc.returncode, samples=samples, npm_samples=npm_samples)
    return proc.returncode if proc.returncode >= 0 else 128-proc.returncode


if __name__ == '__main__':
    sys.exit(main())
