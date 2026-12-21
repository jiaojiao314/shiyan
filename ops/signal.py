"""Configurable Shortcut signal, generation gate, LaunchAgent and Orca adapter."""
import argparse
from contextlib import closing, contextmanager
from datetime import datetime
import json
import os
from pathlib import Path
import plistlib
import re
import sqlite3
import stat
import subprocess
import sys
import time
import uuid
from zoneinfo import ZoneInfo

MARK = b"WEWORK_TARGET_DIRTY"
TERMINAL = {"completed", "failed", "skipped_precheck", "cancelled", "canceled"}
ROOT = Path(os.environ["SHIYAN_HOME"])
STATE = ROOT / "signal"
SOURCE = STATE / "pending.txt"
AGAIN = STATE / "again"
SCHEMA = """
CREATE TABLE IF NOT EXISTS inbox(
    id INTEGER PRIMARY KEY CHECK(id=1), seen INTEGER NOT NULL, checked INTEGER NOT NULL,
    holder TEXT, target INTEGER, slot TEXT, claimed INTEGER NOT NULL
);
INSERT OR IGNORE INTO inbox VALUES(1,0,0,NULL,NULL,NULL,0);
CREATE TABLE IF NOT EXISTS slots(
    slot TEXT PRIMARY KEY, result TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outcomes(
    key TEXT PRIMARY KEY, status TEXT NOT NULL, updated TEXT NOT NULL
);
"""


def initialize():
    if (not ROOT.is_absolute() or ROOT.resolve(strict=True) != ROOT
            or ROOT.stat().st_uid != os.getuid() or ROOT.stat().st_mode & 0o077
            or (ROOT / ".shiyan-local").read_text() != "shiyan-local-v1\n"):
        raise ValueError("请先初始化私有数据目录")
    STATE.mkdir(mode=0o700, exist_ok=True)
    if STATE.is_symlink() or STATE.stat().st_uid != os.getuid() or STATE.stat().st_mode & 0o077:
        raise ValueError("信号目录权限有误")


@contextmanager
def ledger():
    with closing(sqlite3.connect(STATE / "gate.sqlite", timeout=4)) as db:
        db.row_factory = sqlite3.Row
        db.executescript(SCHEMA)
        with db:
            db.execute("BEGIN IMMEDIATE")
            yield db


def marker_count():
    if not SOURCE.exists():
        return 0
    fd = os.open(SOURCE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb", buffering=0) as stream:
        st = os.fstat(fd)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_nlink != 1
                or st.st_mode & 0o022 or st.st_size > 16 * 1024 * 1024):
            raise ValueError("信号文件权限或大小有误")
        data = stream.read(st.st_size)
        if len(data) != st.st_size or not os.path.samestat(st, SOURCE.lstat()):
            raise ValueError("标记正在变动")
    rows = data.splitlines()
    if rows and rows[-1] != MARK and MARK.startswith(rows[-1]) and not data.endswith(b"\n"):
        rows.pop()
    if any(row != MARK for row in rows):
        raise ValueError("标记历史有误")
    return len(rows)


def config():
    file = ROOT / "signal.local.json"
    settings = json.loads(file.read_text(encoding="utf-8"))
    slots = settings["fallback_times"]
    supplements = settings["supplement_times"]
    if (not slots or len(set(slots)) != len(slots)
            or any(not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", time) for time in slots)
            or not set(supplements) <= set(slots)
            or not 1 <= settings.get("max_supplements_per_run", 3) <= 20
            or not 1 <= settings.get("supplement_budget_minutes", 10) <= 60):
        raise ValueError("定时补查配置有误")
    return settings


def slot_now(settings):
    now = datetime.now(ZoneInfo(settings["zone"]))
    minute = now.hour * 60 + now.minute
    for slot in settings["fallback_times"]:
        hh, mm = map(int, slot.split(":"))
        if 0 <= minute - (hh * 60 + mm) < 25:
            return f"{now:%Y-%m-%d}/{slot}"
    return None


def call_orca(settings, action):
    remote = settings["orca"]
    executable = Path(remote["cli"])
    task = str(uuid.UUID(remote["automation_id"]))
    if not executable.is_absolute() or not executable.is_file():
        raise ValueError("请配置本机 Orca CLI 路径")
    command = [str(executable), "automations", action, "--environment", "local",
               "--id", task, "--json"]
    if action == "runs":
        command += ["--limit", "100"]
    env = {key: os.environ[key] for key in ("HOME", "USER", "LANG", "PATH") if key in os.environ}
    info = json.loads(subprocess.check_output(command, env=env, stderr=subprocess.DEVNULL, timeout=8))
    if not info.get("ok"):
        raise ValueError("无法核对 Orca 任务")
    return info["result"]


def idle(settings):
    runs = call_orca(settings, "runs")["runs"]
    return all(row["automationId"] == settings["orca"]["automation_id"]
               and row["status"] in TERMINAL for row in runs)


def current(db):
    return db.execute("SELECT * FROM inbox WHERE id=1").fetchone()


def reserve(db, settings=None):
    row = current(db)
    slot = slot_now(settings) if settings else None
    if slot and db.execute("SELECT 1 FROM slots WHERE slot=?", (slot,)).fetchone():
        slot = None
    try:
        count = marker_count()
        if count < row["seen"]:
            raise ValueError("历史截断，请人工核对")
    except (OSError, ValueError):
        if not slot:
            raise
        count = row["seen"]
    db.execute("UPDATE inbox SET seen=? WHERE id=1", (count,))
    if row["holder"] or (not slot and count <= row["checked"]):
        return False
    if settings and not idle(settings):
        return False
    holder = uuid.uuid4().hex
    db.execute("UPDATE inbox SET holder=?,target=?,slot=?,claimed=0 WHERE id=1",
               (holder, count, slot))
    return True


def claim(db, settings):
    row = current(db)
    if not row["holder"] or row["claimed"]:
        raise ValueError("没有可领取的本轮准入")
    db.execute("UPDATE inbox SET claimed=1 WHERE id=1")
    slot = row["slot"]
    return {"holder": row["holder"], "target": row["target"], "slot": slot,
            "supplement": bool(slot and slot.split("/")[-1] in settings["supplement_times"]),
            "max_supplements": settings.get("max_supplements_per_run", 3),
            "supplement_budget_minutes": settings.get("supplement_budget_minutes", 10)}


def report(db, args):
    row = current(db)
    if not row["claimed"] or args.holder != row["holder"]:
        raise ValueError("本轮令牌不匹配")
    for entry in args.entries:
        key, status = entry.split("=", 1)
        if not re.fullmatch("[0-9a-f]{32,64}", key) or status not in ("stored","verify","unknown"):
            raise ValueError("文章回执格式有误")
        db.execute("INSERT OR REPLACE INTO outcomes VALUES(?,?,?)",
                   (key, status, datetime.now().astimezone().isoformat()))
    if row["slot"]:
        db.execute("INSERT OR REPLACE INTO slots VALUES(?,?)", (row["slot"], args.result))
    checked = row["target"] if args.result == "checked" else row["checked"]
    db.execute("UPDATE inbox SET checked=?,holder=NULL,target=NULL,slot=NULL,claimed=0 WHERE id=1", (checked,))
    return checked


def watch(settings):
    # A follow-up tick can arrive before Orca settles the old run.
    for attempt in range(4):
        with ledger() as db:
            reserved = reserve(db, settings)
            state = current(db)
            followup = not state["holder"] and state["seen"] > state["checked"]
        if reserved:
            call_orca(settings, "run")  # Timeouts leave the reservation intact.
            return {"status":"dispatched"}
        if not followup or attempt == 3:
            return {"status":"idle_or_busy"}
        time.sleep(2 ** attempt)


def write_plist(settings, outfile):
    if settings["zone"] != str(datetime.now().astimezone().tzinfo):
        now = datetime.now().astimezone()
        desired = datetime.now(ZoneInfo(settings["zone"]))
        if now.utcoffset() != desired.utcoffset() or settings["zone"] != "Asia/Shanghai":
            raise ValueError("LaunchAgent 日历使用系统时区，请先核对主机时区")
    project = Path(__file__).resolve().parents[1]
    cal = [dict(zip(("Hour","Minute"), map(int,t.split(":")))) for t in settings["fallback_times"]]
    job = dict(Label="local.example.shiyan-intake",
               ProgramArguments=[sys.executable, "-IB", str(Path(__file__).resolve()), "watch"],
               EnvironmentVariables={"SHIYAN_HOME":str(ROOT)},
               WorkingDirectory=str(project), WatchPaths=[str(SOURCE),str(AGAIN)],
               StartCalendarInterval=cal, ThrottleInterval=2)
    for watched in (SOURCE, AGAIN):
        try:
            watched.touch(exist_ok=False)
        except FileExistsError:
            pass
    with outfile.open("xb") as file:
        plistlib.dump(job, file)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    for name in ("append", "watch", "claim", "status", "recover"):
        commands.add_parser(name)
    p = commands.add_parser("report")
    p.add_argument("holder")
    p.add_argument("result", choices=("checked","blocked"))
    p.add_argument("entries", nargs="*")
    commands.add_parser("plist").add_argument("out", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    initialize()
    if args.action == "watch":
        result = watch(config())
    elif args.action == "plist":
        write_plist(config(),args.out)
        result = {"status":"written"}
    else:
        with ledger() as db:
            if args.action == "append":
                count = marker_count()
                tmp = STATE / (".append-" + uuid.uuid4().hex)
                with tmp.open("xb") as file:
                    file.write(b"\n".join([MARK] * (count + 1)))
                    file.flush()
                    os.fsync(file.fileno())
                os.replace(tmp,SOURCE)
                result = {"status":"signaled","target":count+1}
            elif args.action == "claim":
                result = claim(db, config())
            elif args.action == "report":
                result = {"status":args.result,"checked":report(db,args)}
            elif args.action == "recover":
                if not idle(config()):
                    raise ValueError("仍有在途运行")
                db.execute("UPDATE inbox SET holder=NULL,target=NULL,slot=NULL,claimed=0 WHERE id=1")
                result = {"status":"cleared_after_reconciliation"}
            else:
                result = dict(current(db))
                result["holder"] = bool(result["holder"])
        if args.action == "report" and args.result == "checked":
            try:
                if marker_count() > result["checked"]:
                    AGAIN.touch()
            except (OSError, ValueError):
                result["followup"] = "marker_unavailable"
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, sqlite3.Error, subprocess.SubprocessError, KeyError) as error:
        raise SystemExit(str(error))
