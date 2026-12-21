"""运行一次完整的合成样例并核对结果。"""
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
STATE = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("demo-state")
FIXTURE = ROOT / "examples" / "roof.json"


def run(*args):
    result = subprocess.check_output(
        [sys.executable, str(ROOT / "code/demo.py"), "--state", str(STATE), *map(str,args)],
        text=True, encoding="utf-8")
    print(args[0], result.strip())
    return json.loads(result)


def check(value, expected):
    if value != expected:
        raise SystemExit(f"结果不符: {value!r} != {expected!r}")


if STATE.exists():
    raise SystemExit("请选择一个尚不存在的演示目录")
check(run("plan")["status"], "idle")
check(run("signal")["target"], 1)
owner = run("plan")["holder"]
check(run("plan")["status"], "busy")
check(run("receive", owner, "demo-initial", FIXTURE)["status"], "pending")
check(run("receive", owner, "demo-initial", FIXTURE)["status"], "duplicate")
check(run("signal")["target"], 2)
check(run("finish", owner, "checked")["checked"], 1)
followup = run("plan")["holder"]
check(run("finish", followup, "checked")["checked"], 2)
owner = run("plan", "--slot", "example-day-1330")["holder"]
key = "demo:rain-garden"
before = run("lookup", key)
check(before["stage"], "pending")
check(run("supplement", owner, "demo-supplement", FIXTURE,
          "--target", before["receipt_id"], "--previous", before["version"])["status"], "complete")
check(run("finish", owner, "checked")["checked"], 2)
check(run("plan", "--slot", "example-day-1330")["status"], "idle")
check(run("lookup", key)["stage"], "complete")
check(len(run("search", "排水时间")), 1)
run("note", key, "统一观测口径", "记录同一口径，避免误比", "--issue", "屋顶试验")
check(run("issue", "屋顶试验")[0]["version"], 2)
run("render")
run("backup", STATE / "backup.sqlite")
print("通过。请打开", STATE / "index.html")
