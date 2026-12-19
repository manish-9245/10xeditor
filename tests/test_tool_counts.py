"""Published tool counts match the servers: README.md, llms.txt, site/llms.txt,
site/llms-full.txt and site/index.html vs the live MCP tool lists.

Counts are maintained by hand in those five files (AGENTS.md rule 5), so adding
a tool without updating them must fail here, naming every stale file.

The live count comes from importing each server in its own subprocess (both
modules are called ``server``) and calling ``mcp.list_tools()``. When the
``mcp`` package is not installed locally, the check falls back to counting
``@mcp.tool()`` decorators in the source and says so; CI installs
requirements.txt and sets TENX_REQUIRE_LIVE_TOOL_COUNTS=1, so there a missing
package (or any other import failure) is a failure, never a fallback. Whenever
the live count is available it is also asserted equal to the decorator count,
so the fallback cannot silently drift from reality. No network is used.
"""
import ast
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SERVERS = ("kdenlive-pro", "garageband-pro")
DOCS = ("README.md", "llms.txt", "site/llms.txt", "site/llms-full.txt", "site/index.html")
REQUIRE_LIVE = os.environ.get("TENX_REQUIRE_LIVE_TOOL_COUNTS") == "1"

_count = 0


def ok(cond, msg: str) -> None:
    global _count
    assert cond, msg
    _count += 1


def decorator_count(server: str) -> int:
    """Tools registered with @mcp.tool() in the server source (the local fallback)."""
    tree = ast.parse((REPO / "mcp" / server / "server.py").read_text())
    n = 0
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for dec in node.decorator_list:
                fn = dec.func if isinstance(dec, ast.Call) else dec
                if isinstance(fn, ast.Attribute) and fn.attr == "tool" \
                        and isinstance(fn.value, ast.Name) and fn.value.id == "mcp":
                    n += 1
    return n


_LOAD = """
import asyncio, sys
sys.path.insert(0, sys.argv[1])
try:
    import server as s
except ModuleNotFoundError as e:
    if e.name == "mcp" or (e.name or "").startswith("mcp."):
        print("MCP_PACKAGE_MISSING")
        sys.exit(3)
    raise
print(len(asyncio.run(s.mcp.list_tools())))
"""


def live_count(server: str):
    """len(mcp.list_tools()) for one server, or None if the mcp package is absent."""
    scratch = tempfile.mkdtemp(prefix="10x-counts-")
    env = {**os.environ, "KDENLIVE_PRO_ROOT": f"{scratch}/projects",
           "TENX_HOME": f"{scratch}/tenx", "GBPRO_ROOT": f"{scratch}/music"}
    r = subprocess.run([sys.executable, "-c", _LOAD, str(REPO / "mcp" / server)],
                       capture_output=True, text=True, cwd=scratch, env=env, timeout=120)
    if r.returncode == 3:
        ok(not REQUIRE_LIVE,
           f"{server}: mcp package not installed but TENX_REQUIRE_LIVE_TOOL_COUNTS=1; "
           "install requirements.txt so the live tool count can be checked")
        return None
    ok(r.returncode == 0, f"{server} failed to load:\n{(r.stdout + r.stderr)[-2000:]}")
    return int(r.stdout.strip().splitlines()[-1])


def extract(text: str) -> dict:
    """Every published count in one document, grouped by server (plus the badge total)."""
    found = {s: [] for s in SERVERS}
    found["total"] = []
    for server in SERVERS:
        # "kdenlive-pro, 127 tools" / "kdenlive-pro with 127 tools" / "<b>kdenlive-pro</b><span>127 tools"
        found[server] += [int(n) for n in re.findall(rf"{server}[^0-9]{{0,40}}?(\d+)\s+tools\b", text)]
        # README table row: "| `kdenlive-pro` MCP server + skill | 127 | ..."
        found[server] += [int(n) for n in re.findall(rf"`{server}`[^\n|]*\|\s*(\d+)\s*\|", text)]
    # README EffectCraft row: "| ... (`ec_*` tools) | in the 127 | ..." (part of kdenlive-pro)
    found["kdenlive-pro"] += [int(n) for n in re.findall(r"\|\s*in the (\d+)\s*\|", text)]
    # README badge: ".../badge/MCP%20tools-178-..."
    found["total"] += [int(n) for n in re.findall(r"MCP%20tools-(\d+)-", text)]
    # site/index.html stats: '<b data-count="127">127</b><span>video tools ...' (both numbers count)
    for attr, shown, kind in re.findall(r'data-count="(\d+)">(\d+)</b><span>(video|music) tools', text):
        found["kdenlive-pro" if kind == "video" else "garageband-pro"] += [int(attr), int(shown)]
    # site/index.html example prompt: '"Animate the stat 127 counting up, ..."'
    found["kdenlive-pro"] += [int(n) for n in re.findall(r"Animate the stat (\d+) counting", text)]
    return found


# The extractor itself: a stale or reworded count must be seen, not skipped.
ok(extract("kdenlive-pro, 999 tools; garageband-pro with 888 tools")
   == {"kdenlive-pro": [999], "garageband-pro": [888], "total": []},
   "extract() reads the 'name, N tools' phrasing")

expected = {}
for server in SERVERS:
    live, decorated = live_count(server), decorator_count(server)
    if live is None:
        print(f"  note: mcp package not installed; {server} count taken from "
              f"@mcp.tool() decorators ({decorated}), not a live import")
        expected[server] = decorated
    else:
        ok(live == decorated,
           f"{server}: live list_tools() count {live} != @mcp.tool() decorator count {decorated}; "
           "tools are being registered some other way, update this check's fallback")
        ok(live > 0, f"{server}: live tool count is {live}")
        expected[server] = live
    print(f"  {server}: {expected[server]} tools")
expected["total"] = sum(expected[s] for s in SERVERS)

problems = []
for rel in DOCS:
    found = extract((REPO / rel).read_text())
    for key in (*SERVERS, "total"):
        if key != "total":
            ok(bool(found[key]), f"{rel}: no published {key} tool count found; "
                                  "the count was removed or reworded past this check")
        for n in found[key]:
            _count += 1
            if n != expected[key]:
                problems.append(f"{rel}: says {n} {key} tools, live count is {expected[key]}")
ok(not problems, "stale tool counts (update these files, AGENTS.md rule 5):\n  "
   + "\n  ".join(dict.fromkeys(problems)))

print(f"{Path(__file__).name}: {_count} assertions passed")
print(f"ASSERTIONS {_count}")
