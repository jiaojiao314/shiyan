"""拾研离线演示。仅使用本地合成资料和标准库。"""
import argparse
import base64
from contextlib import closing
from hashlib import sha256
from html import escape
import json
from pathlib import Path
import sqlite3
import uuid

MARK = b"WEWORK_TARGET_DIRTY"
SCHEMA = """
CREATE TABLE IF NOT EXISTS progress (
  id INTEGER PRIMARY KEY CHECK(id=1), checked INTEGER NOT NULL, target INTEGER,
  holder TEXT, slot TEXT
);
INSERT OR IGNORE INTO progress VALUES (1,0,NULL,NULL,NULL);
CREATE TABLE IF NOT EXISTS completed_slot (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS article (
  source_key TEXT PRIMARY KEY, receipt_id TEXT UNIQUE, version INTEGER,
  stage TEXT, title TEXT, url TEXT, preview TEXT, body TEXT, image TEXT
);
CREATE TABLE IF NOT EXISTS receipt (
  id TEXT PRIMARY KEY, digest TEXT, outcome TEXT, source_key TEXT, version INTEGER
);
CREATE TABLE IF NOT EXISTS note (
  id INTEGER PRIMARY KEY, source_key TEXT, version INTEGER, quote TEXT,
  text TEXT, issue TEXT
);
"""


def signal_count(path):
    # 与部署版使用相同的完整标记思路。演示把第一条标记作为零基线之后的第一批。
    if not path.exists():
        return 0
    data = path.read_bytes()
    rows = data.split(b"\n")
    if rows[-1] != MARK and MARK.startswith(rows[-1]):
        rows.pop()
    if any(row != MARK for row in rows):
        raise ValueError("标记文件发生替换或损坏，请人工核对")
    return len(rows)


def reserve(db, marker, slot):
    state = db.execute("SELECT * FROM progress WHERE id=1").fetchone()
    current = signal_count(marker)
    if current < max(state["checked"], state["target"] or 0):
        raise ValueError("标记历史被截断，请核对后重设基线")
    if state["holder"]:
        return {"status": "busy", "target": state["target"]}
    if slot and db.execute("SELECT 1 FROM completed_slot WHERE id=?", (slot,)).fetchone():
        slot = None
    if current == state["checked"] and not slot:
        return {"status": "idle"}
    token = uuid.uuid4().hex
    db.execute("UPDATE progress SET target=?, holder=?, slot=? WHERE id=1", (current, token, slot))
    return {"status": "ready", "target": current, "holder": token, "slot": slot}


def finish(db, token, checked):
    state = db.execute("SELECT * FROM progress WHERE id=1").fetchone()
    if not state["holder"] or token != state["holder"]:
        raise ValueError("持有令牌不匹配")
    if checked and state["slot"]:
        db.execute("INSERT INTO completed_slot VALUES (?)", (state["slot"],))
    boundary = state["target"] if checked else state["checked"]
    db.execute("UPDATE progress SET checked=?,target=NULL,holder=NULL,slot=NULL WHERE id=1", (boundary,))
    return {"status": "checked" if checked else "blocked", "checked": boundary}


def article_row(db, key):
    row = db.execute("SELECT * FROM article WHERE source_key=?", (key,)).fetchone()
    if row is None:
        raise ValueError("原条目不存在")
    return row


def ingest(db, args):
    state = db.execute("SELECT holder FROM progress WHERE id=1").fetchone()
    if args.holder != state["holder"]:
        raise ValueError("请在当前领取的批次中处理")
    data = args.fixture.read_bytes()
    fixture = json.loads(data)
    root = args.fixture.resolve().parent
    image = (root / fixture["image"]).resolve()
    if image.parent != root or not image.is_file() or image.suffix != ".svg":
        raise ValueError("演示只读取样例目录中的合成配图")
    image_data = image.read_bytes() if args.action == "supplement" else b""
    fingerprint = json.dumps([args.action, args.stage, args.target, args.previous, sha256(data).hexdigest(),
                              sha256(image_data).hexdigest()], separators=(",", ":"))
    digest = sha256(fingerprint.encode()).hexdigest()
    old_receipt = db.execute("SELECT * FROM receipt WHERE id=?", (args.id,)).fetchone()
    if old_receipt:
        if old_receipt["digest"] != digest:
            raise ValueError("同一操作号对应不同内容")
        return {"status": "duplicate", "id": args.id, "version": old_receipt["version"],
                "original": old_receipt["outcome"]}
    key = fixture["source_key"]
    if args.action == "receive":
        old = db.execute("SELECT * FROM article WHERE source_key=?", (key,)).fetchone()
        if old:
            status, version = "duplicate_source", old["version"]
        else:
            version, status = 1, "pending"
            db.execute("INSERT INTO article VALUES (?,?,?,?,?,?,?,?,?)",
                       (key, args.id, version, status, fixture["title"],
                        fixture["url"], fixture["preview"], "", ""))
    else:
        old = article_row(db, key)
        if old["receipt_id"] != args.target or old["version"] != args.previous or old["stage"] == "complete":
            raise ValueError("目标或版本已变化，请 lookup 后核对")
        if fixture["url"] != old["url"] or not fixture["paragraphs"] or not image_data:
            raise ValueError("来源不符或原件不完整")
        status, version = "complete", old["version"] + 1
        db.execute("UPDATE article SET version=?,stage=?,body=?,image=? WHERE source_key=?",
                   (version, status, "\n".join(fixture["paragraphs"]),
                    base64.b64encode(image_data).decode("ascii"), key))
    db.execute("INSERT INTO receipt VALUES (?,?,?,?,?)", (args.id, digest, status, key, version))
    return {"status": status, "id": args.id, "key": key, "version": version}


def add_note(db, args):
    article = article_row(db, args.key)
    if args.quote not in article["body"]:
        raise ValueError("批注选段必须来自该版本正文")
    db.execute("INSERT INTO note(source_key,version,quote,text,issue) VALUES (?,?,?,?,?)",
               (args.key, article["version"], args.quote, args.text, args.issue))
    return {"status": "saved", "version": article["version"]}


def issue_history(db, name):
    return [dict(row) for row in db.execute(
        "SELECT source_key,version,quote,text FROM note WHERE issue=? ORDER BY id", (name,))]


def render(db, path):
    parts = ['<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>拾研离线演示</title>',
             '<style>body{max-width:48rem;margin:3rem auto;padding:0 1rem;font:17px/1.7 system-ui}'
             'article{border-top:1px solid #bbb;margin:2rem 0}img{max-width:100%}</style>',
             '<h1>拾研离线演示</h1><p>合成样例 · 可用浏览器页内搜索</p>']
    for row in db.execute("SELECT * FROM article ORDER BY title"):
        text = row["body"] or row["preview"]
        parts += [f'<article><h2>{escape(row["title"])}</h2>',
                  '<p>原件完整</p>' if row["stage"] == "complete" else '<p>待补原件</p>']
        parts += [f'<p>{escape(line)}</p>' for line in text.splitlines()]
        if row["image"]:
            parts.append(f'<img alt="合成流程配图" src="data:image/svg+xml;base64,{row["image"]}">')
        parts.append('</article>')
    path.write_text("\n".join(parts) + "\n", encoding="utf-8")
    return {"status": "rendered", "file": str(path)}


def parser():
    root = argparse.ArgumentParser(description=__doc__)
    root.add_argument("--state", type=Path, default=Path("demo-state"))
    commands = root.add_subparsers(dest="action", required=True)
    commands.add_parser("signal")
    commands.add_parser("plan").add_argument("--slot")
    fin = commands.add_parser("finish")
    fin.add_argument("holder")
    fin.add_argument("result", choices=("checked", "blocked"))
    for action in ("receive", "supplement"):
        op = commands.add_parser(action)
        op.add_argument("holder")
        op.add_argument("id")
        op.add_argument("fixture", type=Path)
        op.set_defaults(stage="pending" if action == "receive" else "complete", target=None, previous=None)
        if action == "supplement":
            op.add_argument("--target", required=True)
            op.add_argument("--previous", type=int, required=True)
    commands.add_parser("lookup").add_argument("key")
    commands.add_parser("search").add_argument("query")
    note = commands.add_parser("note")
    for field in ("key", "quote", "text"):
        note.add_argument(field)
    note.add_argument("--issue")
    commands.add_parser("issue").add_argument("name")
    commands.add_parser("render")
    commands.add_parser("backup").add_argument("destination", type=Path)
    return root


def main():
    args = parser().parse_args()
    args.state.mkdir(mode=0o700, exist_ok=True)
    marker = args.state / "pending.txt"
    with closing(sqlite3.connect(args.state / "demo.sqlite")) as db:
        db.row_factory = sqlite3.Row
        db.executescript(SCHEMA)
        with db:
            if args.action != "backup":
                db.execute("BEGIN IMMEDIATE")
            if args.action == "signal":
                count = signal_count(marker)
                tmp = marker.with_suffix(".tmp")
                tmp.write_bytes(b"\n".join([MARK] * (count + 1)))
                tmp.replace(marker)
                result = {"status": "signaled", "target": count + 1}
            elif args.action == "plan":
                result = reserve(db, marker, args.slot)
            elif args.action == "finish":
                result = finish(db, args.holder, args.result == "checked")
            elif args.action in ("receive", "supplement"):
                result = ingest(db, args)
            elif args.action == "lookup":
                row = article_row(db, args.key)
                result = {name: row[name] for name in ("source_key", "receipt_id", "version", "stage", "title")}
            elif args.action == "search":
                result = [dict(row) for row in db.execute(
                    "SELECT source_key,title,version FROM article WHERE stage='complete' "
                    "AND (instr(title,?) OR instr(body,?))", (args.query, args.query))]
            elif args.action == "note":
                result = add_note(db, args)
            elif args.action == "issue":
                result = issue_history(db, args.name)
            elif args.action == "render":
                result = render(db, args.state / "index.html")
            elif args.action == "backup":
                with args.destination.open("xb"):
                    pass
                with closing(sqlite3.connect(args.destination)) as backup:
                    db.backup(backup)
                    if backup.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                        raise ValueError("备份完整性检查失败")
                result = {"status": "backed_up", "file": str(args.destination)}
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, sqlite3.Error) as exc:
        raise SystemExit(str(exc))
