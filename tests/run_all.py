#!/usr/bin/env python3
"""Run every tests/test_*.py in its own process (each gets a fresh scratch workspace) and print a summary.

    python3 tests/run_all.py            # all tests
    python3 tests/run_all.py layout version  # only files whose name contains one of the words

Exits non-zero if any test fails. Needs ffmpeg on PATH; render tests also need melt (they are skipped with a reason otherwise).
"""
import re
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent


def main() -> int:
    want = sys.argv[1:]
    files = sorted(f for f in HERE.glob("test_*.py") if not want or any(w in f.stem for w in want))
    total, failed, t0 = 0, [], time.time()
    for f in files:
        t = time.time()
        r = subprocess.run([sys.executable, str(f)], capture_output=True, text=True, cwd=HERE, timeout=900)
        n = sum(int(x) for x in re.findall(r"^ASSERTIONS (\d+)$", r.stdout, re.M))
        total += n
        for line in r.stdout.splitlines():
            if line.startswith("  SKIP:"):
                print(f"  {f.name}: {line.strip()}")
        if r.returncode:
            failed.append(f.name)
            print(f"FAIL {f.name} ({time.time() - t:.1f}s)\n{(r.stdout + r.stderr)[-2000:]}")
        else:
            print(f"ok   {f.name}: {n} assertions ({time.time() - t:.1f}s)")
    print(f"\n{len(files) - len(failed)}/{len(files)} files passed, {total} assertions, {time.time() - t0:.0f}s")
    if failed:
        print("failed: " + ", ".join(failed))
    return 1 if failed or not files else 0


if __name__ == "__main__":
    sys.exit(main())
