"""Installer dry-run regressions for checksum, rsync, dependencies and command links."""
import os
import subprocess
import tempfile
from pathlib import Path

from _common import done, ok

REPO = Path(__file__).resolve().parent.parent
INSTALL = REPO / "install.sh"
SITE_INSTALL = REPO / "site" / "install.sh"


def executable(path: Path, contents: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(contents)
    path.chmod(0o755)


def environment(root: Path) -> tuple[dict[str, str], Path, Path]:
    home = root / "home"
    tenx = root / "tenx"
    fakebin = root / "bin"
    home.mkdir()
    tenx.mkdir()
    fakebin.mkdir()
    executable(fakebin / "python3.12", '#!/bin/sh\n[ "${1:-}" = "--version" ] && echo "Python 3.12.0"\n')
    executable(fakebin / "uname", '#!/bin/sh\ncase "${1:-}" in -s) echo Linux;; -m) echo x86_64;; esac\n')
    executable(fakebin / "fluidsynth", "#!/bin/sh\nexit 0\n")
    executable(fakebin / "rsync", '#!/bin/sh\n[ "${RSYNC_FAIL:-0}" = 1 ] && { echo "simulated rsync failure" >&2; exit 23; }\nexit 0\n')
    executable(fakebin / "shasum", '#!/bin/sh\nprintf "abc  %s\\n" "${3:-}"\n')
    executable(fakebin / "curl", '''#!/bin/sh
echo "$*" >> "$CURL_LOG"
if [ "${CURL_MODE:-}" = "cache-repair" ]; then
    case "$*" in
        *kit.sha256*) printf "abc  kit.sha256\\n"; exit 0;;
        *10xeditor-kit.tar.gz*) echo "simulated archive fetch" >&2; exit 23;;
    esac
fi
exit 22
''')
    executable(home / "Applications/kdenlive.app/Contents/MacOS/melt", "#!/bin/sh\nexit 0\n")
    env = os.environ.copy()
    env.update({
        "HOME": str(home),
        "TENX_HOME": str(tenx),
        "TENX_FORCE": "1",
        "CURL_LOG": str(root / "curl.log"),
        "PATH": f"{fakebin}:/usr/bin:/bin:/usr/sbin:/sbin",
    })
    return env, home, tenx


def run_installer(script: Path, env: dict[str, str], *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["bash", str(script), *args], env=env, capture_output=True, text=True, timeout=30)


with tempfile.TemporaryDirectory(prefix="10x-installer-") as tmp:
    root = Path(tmp)
    env, _, tenx = environment(root)
    (tenx / "kit").mkdir()
    env["RSYNC_FAIL"] = "1"
    result = run_installer(INSTALL, env, "--dry-run", "--no-claude")
    ok(result.returncode != 0, "rsync comparison failure exits unsuccessfully")
    ok("simulated rsync failure" in result.stderr and "could not compare local kit" in result.stdout,
       "rsync comparison errors are surfaced")
    ok("already installed, unchanged" not in result.stdout, "rsync failure is not reported as an unchanged kit")

for stale_kind in ("file", "dangling symlink", "directory symlink"):
    with tempfile.TemporaryDirectory(prefix="10x-installer-") as tmp:
        root = Path(tmp)
        env, _, tenx = environment(root)
        kit = tenx / "kit"
        external = root / "external"
        if stale_kind == "file":
            kit.write_text("stale")
        elif stale_kind == "dangling symlink":
            kit.symlink_to(root / "missing")
        else:
            external.mkdir()
            (external / "sentinel").write_text("keep")
            kit.symlink_to(external, target_is_directory=True)
        env["RSYNC_FAIL"] = "1"
        result = run_installer(INSTALL, env, "--no-claude")
        ok(result.returncode != 0, f"{stale_kind} test stops at the controlled rsync failure")
        ok("simulated rsync failure" in result.stderr, f"{stale_kind} is cleared before synchronization")
        ok(kit.is_dir() and not kit.is_symlink(), f"{stale_kind} is replaced with the kit directory")
        if stale_kind == "directory symlink":
            ok((external / "sentinel").read_text() == "keep", "external directory contents remain untouched")

with tempfile.TemporaryDirectory(prefix="10x-installer-") as tmp:
    root = Path(tmp)
    env, _, _ = environment(root)
    result = run_installer(SITE_INSTALL, env, "--dry-run", "--no-claude")
    curl_log = Path(env["CURL_LOG"])
    ok(result.returncode == 0,
       f"remote dry-run succeeds when the checksum endpoint is unavailable "
       f"(exit {result.returncode}):\n{result.stdout}\n{result.stderr}")
    ok(not curl_log.exists() or "kit.sha256" not in curl_log.read_text(), "remote dry-run skips the checksum request")
    ok("10xeditor-kit.tar.gz" in result.stdout, "remote dry-run still lists the planned kit download")
    ok(INSTALL.read_bytes() == SITE_INSTALL.read_bytes(), "published installer matches install.sh")

with tempfile.TemporaryDirectory(prefix="10x-installer-") as tmp:
    root = Path(tmp)
    env, _, tenx = environment(root)
    kit = tenx / "kit"
    required = (
        "requirements.txt",
        "mcp/kdenlive-pro/server.py",
        "mcp/garageband-pro/server.py",
        "skills/kdenlive-pro/SKILL.md",
        "skills/garageband-pro/SKILL.md",
    )
    for relative in required:
        path = kit / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("present")
    (kit / ".kit.sha256").write_text("abc\n")
    env["CURL_MODE"] = "cache-repair"
    result = run_installer(SITE_INSTALL, env, "--no-claude")
    curl_log = Path(env["CURL_LOG"]).read_text()
    ok(result.returncode != 0 and "simulated archive fetch" in result.stderr,
       "a cached kit missing a required file triggers a refresh")
    ok("10xeditor-kit.tar.gz" in curl_log, "missing 10x command forces a kit download despite a matching checksum")

with tempfile.TemporaryDirectory(prefix="10x-installer-") as tmp:
    root = Path(tmp)
    env, _, tenx = environment(root)
    kit = tenx / "kit"
    kit.mkdir()
    (kit / "requirements.txt").write_text("mcp\nnumpy\nyt-dlp\ngdown\nyoutube-transcript-api\n")
    venv = tenx / "venv"
    (venv / ".10x-requirements.sha256").parent.mkdir(parents=True)
    (venv / ".10x-requirements.sha256").write_text("abc\n")
    import_log = root / "imports.log"
    env["IMPORT_LOG"] = str(import_log)
    executable(venv / "bin/python", '#!/bin/sh\nprintf "%s\\n" "$*" >> "$IMPORT_LOG"\ncase "$*" in *gdown*youtube_transcript_api*) exit 1;; *) exit 0;; esac\n')
    result = run_installer(INSTALL, env, "--dry-run", "--no-claude")
    ok(result.returncode == 0, "dependency check dry-run completes")
    ok("would install mcp · numpy · yt-dlp · gdown · youtube-transcript-api" in result.stdout,
       "missing declared packages trigger the install plan")
    ok("gdown" in import_log.read_text() and "youtube_transcript_api" in import_log.read_text(),
       "installer checks both declared modules")

with tempfile.TemporaryDirectory(prefix="10x-installer-") as tmp:
    root = Path(tmp)
    env, home, tenx = environment(root)
    kit_bin = tenx / "kit/bin/10x"
    installed_bin = tenx / "bin/10x"
    kit_bin.parent.mkdir(parents=True)
    installed_bin.parent.mkdir(parents=True)
    kit_bin.write_bytes((REPO / "bin/10x").read_bytes())
    installed_bin.write_bytes(kit_bin.read_bytes())
    installed_bin.chmod(0o755)
    link_dir = home / ".local/bin"
    link_dir.mkdir(parents=True)
    unrelated = root / "other-command"
    executable(unrelated, "#!/bin/sh\nexit 0\n")
    (link_dir / "10x").symlink_to(unrelated)
    (tenx / "kit").mkdir(exist_ok=True)
    (tenx / "kit/bin").mkdir(exist_ok=True)
    (tenx / "kit/bin/10x").write_bytes(kit_bin.read_bytes())
    result = run_installer(INSTALL, env, "--dry-run", "--no-claude")
    ok(result.returncode == 0, "command-link dry-run completes")
    ok("10x command already installed" not in result.stdout, "unrelated symlink is not considered installed")
    ok(f"[dry-run] ln -sf {installed_bin} {link_dir / '10x'}" in result.stdout,
       "installer plans to repair the command symlink")

with tempfile.TemporaryDirectory(prefix="10x-installer-") as tmp:
    root = Path(tmp)
    env, _, tenx = environment(root)
    python = tenx / "venv/bin/python"
    import_log = root / "doctor-imports.log"
    env["IMPORT_LOG"] = str(import_log)
    executable(python, '#!/bin/sh\nif [ "${1:-}" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi\nprintf "%s\\n" "$*" >> "$IMPORT_LOG"\nexit 1\n')
    result = subprocess.run(["bash", str(REPO / "bin/10x"), "doctor"], env=env, capture_output=True, text=True, timeout=30)
    ok("python packages" in result.stdout, "doctor reports missing Python dependencies")
    ok("gdown" in import_log.read_text() and "youtube_transcript_api" in import_log.read_text(),
       "doctor checks every required module")


with tempfile.TemporaryDirectory(prefix="10x-installer-") as tmp:   # a dry run of the optional extras never says they are installed
    root = Path(tmp)
    env, _, tenx = environment(root)
    kit = tenx / "kit"
    for relative in ("requirements.txt", "requirements-judge.txt", "requirements-upscale.txt", "requirements-stems.txt",
                     "mcp/garageband-pro/judge.py", "mcp/kdenlive-pro/upscale.py", "mcp/kdenlive-pro/stems.py"):
        (kit / relative).parent.mkdir(parents=True, exist_ok=True)
        (kit / relative).write_text("x\n")
    result = run_installer(INSTALL, env, "--dry-run", "--no-claude", "--judge", "--upscale", "--stems")
    for extra in ("music judge", "AI upscaling", "stem separation"):
        ok(f"would install {extra}" in result.stdout, f"dry-run says it would install {extra}:\n{result.stdout[-1500:]}")
        ok(f"{extra} installed" not in result.stdout, f"dry-run does not report {extra} as installed")

with tempfile.TemporaryDirectory(prefix="10x-installer-") as tmp:   # a dry run with Homebrew present asks nothing, even with no terminal
    root = Path(tmp)
    env, home, _ = environment(root)
    (home / "Applications/kdenlive.app/Contents/MacOS/melt").unlink()   # Kdenlive missing: Homebrew would install it
    executable(root / "bin" / "brew", "#!/bin/sh\nexit 0\n")
    for script in (INSTALL, SITE_INSTALL):
        result = subprocess.run(["bash", str(script), "--dry-run", "--no-claude"], env=env, capture_output=True, text=True, timeout=30,
                                stdin=subprocess.DEVNULL, start_new_session=True)   # no controlling terminal, as when piped from curl
        ok(result.returncode == 0 and "[dry-run] brew install --cask kdenlive" in result.stdout,
           f"{script.name} dry run shows the Homebrew step without asking: {result.returncode} {result.stdout[-300:]} {result.stderr[-300:]}")

done(__file__)
