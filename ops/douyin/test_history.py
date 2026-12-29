import hashlib
import importlib.util
from pathlib import Path
import tempfile
import json
import shutil
import subprocess
import sys
import fcntl
import unittest

MODULE = Path(__file__).resolve().parent / "history.py"
spec = importlib.util.spec_from_file_location("history", MODULE)
history = importlib.util.module_from_spec(spec)
spec.loader.exec_module(history)


def snapshot(start, end, ids, account="me"):
    return {
        "account": account, "started_at": start + "+08:00",
        "finished_at": end + "+08:00", "complete": True,
        "items": [{"id": x, "title": x, "author": "", "kind": "video"} for x in ids],
    }


class HistoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Path(self.tmp.name) / "data"
        self.first = snapshot("2026-12-04T15:10", "2026-12-04T15:11", ["old"])

    def test_invalid_input_and_switch_leave_history_intact(self):
        for patch in ({"complete": False}, {"started_at": "2026-12-04T00:00"},
                      {"items": [{}]}, {"items": self.first["items"] * 2},
                      {"finished_at": "2026-12-04T11:00+08:00"}):
            with self.assertRaises(ValueError):
                history.record(self.store, {**self.first, **patch})
        history.record(self.store, self.first)
        history.record(self.store, self.first)
        for patch in ({"account": "other"}, {"items": []},
                      {"started_at": "2026-12-04T15:10:30+08:00"}):
            with self.assertRaises(ValueError):
                history.record(self.store, {**self.first, **patch})
        self.assertEqual(len(list(self.store.glob("*/*.json"))), 1)
        self.assertEqual(history.report(self.store, "2026-12-03")["coverage"], "unobserved")

    def test_first_day_and_midnight_and_missing_boundary(self):
        history.record(self.store, self.first)
        history.record(self.store, snapshot("2026-12-04T20:00", "2026-12-04T20:01",
                                             ["old", "same-day"]))
        history.record(self.store, snapshot("2026-12-05T00:00", "2026-12-05T00:01",
                                             ["old", "same-day", "near-midnight"]))
        history.record(self.store, snapshot("2026-12-05T08:40", "2026-12-05T08:41",
                                             ["morning"]))
        history.record(self.store, snapshot("2026-12-06T08:40", "2026-12-06T08:41",
                                             ["morning", "date-unclear"]))
        first = history.report(self.store, "2026-12-04")
        self.assertEqual(first["coverage"], "partial")
        self.assertEqual([x["id"] for x in first["confirmed"]], ["same-day"])
        self.assertEqual([x["id"] for x in first["boundary_estimates"]], ["near-midnight"])
        self.assertFalse(first["cross_day_unassigned"])
        second = history.report(self.store, "2026-12-05")
        self.assertEqual([x["id"] for x in second["confirmed"]], ["morning"])
        self.assertEqual([x["id"] for x in second["cross_day_unassigned"]], ["date-unclear"])
        self.assertFalse(second["boundary_estimates"])

    def test_report_counts_same_id_verified_original_without_rewriting_history(self):
        history.record(self.store, self.first)
        snap = snapshot("2026-12-04T20:00", "2026-12-04T20:01", ["123", "456", "789"])
        for row, kind in zip(snap["items"], ["视频", "待核实", "视频"]):
            row["kind"] = kind
        path = history.record(self.store, snap)
        before = path.read_bytes()
        for work, target in [("123", "123"), ("456", "777")]:
            raw = json.dumps(dict(id=work, kind="原生长文", work_url="https://www.douyin.com/article/" + target)).encode()
            directory = self.store.parent / "originals" / work / hashlib.sha256(raw).hexdigest()
            directory.mkdir(parents=True)
            (directory / "original.json").write_bytes(raw)
        report = history.report(self.store, "2026-12-04")
        self.assertEqual([i["kind"] for i in report["confirmed"]], ["原生长文", "待核实", "视频"])
        self.assertEqual(report["kind_counts"], {"视频": 1, "原生长文": 1, "图文": 0, "待核实": 1})
        self.assertEqual(path.read_bytes(), before)

    def test_regular_midnight_pair_has_estimated_coverage(self):
        history.record(self.store, snapshot("2026-12-04T00:00", "2026-12-04T00:01", ["a"]))
        history.record(self.store, snapshot("2026-12-05T00:00", "2026-12-05T00:01", ["a", "b"]))
        report = history.report(self.store, "2026-12-04")
        self.assertEqual(report["coverage"], "midnight_snapshots")
        self.assertEqual([x["id"] for x in report["boundary_estimates"]], ["b"])
        self.assertEqual(self.store.stat().st_mode & 0o777, 0o700)
        self.assertEqual(next(self.store.glob("*/*.json")).stat().st_mode & 0o777, 0o600)

    def test_report_rejects_mixed_accounts_and_noncanonical_day(self):
        history.record(self.store, self.first)
        later = snapshot("2026-12-04T16:00", "2026-12-04T16:01", ["new"])
        path = history.record(self.store, later)
        with self.assertRaises(ValueError):
            history.report(self.store, "20261204")
        path.write_text(json.dumps({**later, "account":"another"}))
        with self.assertRaises(ValueError):
            history.report(self.store, "2026-12-04")

    def test_symlink_cannot_redirect_day(self):
        self.store.mkdir()
        (self.store / "2026-12-04").symlink_to(self.tmp.name)
        with self.assertRaises(ValueError):
            history.record(self.store, self.first)

    def test_cli_uses_private_store_and_refuses_concurrent_capture(self):
        home = Path(self.tmp.name).resolve()
        (home / ".shiyan-local").write_text("shiyan-local-v1\n")
        store = home / "douyin" / "collections"
        history.record(store, self.first)
        (home / "douyin").chmod(0o700)
        def cli(*args):
            return subprocess.run([sys.executable, "-IB", MODULE.with_name("douyin"), *args],
                env={"SHIYAN_HOME":str(home), "PATH":str(home), "HOME":str(home)},
                text=True, capture_output=True)
        result = cli("report", "2026-12-04")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["account"], "me")
        with (store / ".capture.lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertIn("正在采集", cli("record").stderr)
        self.assertIn("作品 ID", cli("media", "../1", str(home)).stderr)
        self.assertIn("已存在", cli("snapshot", str(home / ".shiyan-local")).stderr)

    def test_record_with_two_simulated_pages(self):
        home = Path(self.tmp.name).resolve()
        (home / ".shiyan-local").write_text("shiyan-local-v1\n")
        ego = home / "ego-browser"
        ego.write_text("""#!/bin/sh
{ /bin/cat <<'JS'
const createTaskSpace = async () => ({spaceId:1, page: () => mockPage});
const listTaskSpaces = async () => typeof result === "undefined" ? [] :
  [{id:1, name:"抖音收藏日报 · 采集", ownership:"agent"}];
const useTaskSpace = async () => ({finish: async () => console.log("finished")});
const url = "https://www.douyin.com/aweme/v1/web/aweme/listcollection/";
const mockPage = {
  goto: async () => {},
  events: async () => [0, 1].flatMap(requestId => [
    {method:"Network.requestWillBeSent", params:{requestId, request:{url, postData:"cursor="+requestId}}},
    {method:"Network.responseReceived", params:{requestId, response:{url, status:200}}},
    {method:"Network.loadingFinished", params:{requestId}}
  ]),
  cdp: async (method, {requestId:i}) => ({body:JSON.stringify({
    status_code:0, has_more:!i, sec_uid:process.env.TESTACCOUNT, cursor:i+1,
    aweme_list:[{aweme_id:String(i+1), desc:"fake"}]
  })})
};
JS
/bin/cat
} | """ + '"' + shutil.which("node") + '" --input-type=module\n')
        ego.chmod(0o700)
        def run(*args, account="fake"):
            return subprocess.run([sys.executable, "-IB", MODULE.with_name("douyin"), *args],
                env={"SHIYAN_HOME":str(home), "HOME":str(home), "PATH":str(home), "TESTACCOUNT":account},
                text=True, capture_output=True)
        record = run("record")
        self.assertEqual(record.returncode, 0, record.stderr)
        self.assertIn("finished", record.stdout)
        store = home / "douyin" / "collections"
        first = history.load(history.files(store)[0])
        self.assertEqual([row["id"] for row in first["items"]], ["1", "2"])
        self.assertIn("账号", run("record", account="changed").stderr)
        self.assertEqual(len(history.files(store)), 1)
        target = home / "snapshot.json"
        self.assertEqual(run("snapshot", target).returncode, 0)
        self.assertTrue(target.exists())
        self.assertNotEqual(run("snapshot", target).returncode, 0)

    def test_media_isolation_and_handoff(self):
        home = Path(self.tmp.name).resolve()
        (home / ".shiyan-local").write_text("shiyan-local-v1\n")
        ego = home / "ego-browser"
        ego.write_text("""#!/bin/sh
{ /bin/cat <<'JS'
const state = await import("node:fs");
const file = process.env.HOME + "/spaces.json";
const listTaskSpaces = async () => JSON.parse(state.readFileSync(file));
const save = data => state.writeFileSync(file, JSON.stringify(data));
const createTaskSpace = async name => {
  const current = {name, id:5 + (await listTaskSpaces()).filter(s => s.id >= 5).length, ownership:"agent"};
  save([...(await listTaskSpaces()), current]);
  return {spaceId:current.id, page:() => mockPage, handOff:async () => {
    current.ownership = "agentDelegatedToUser";
    save((await listTaskSpaces()).map(s => s.id === current.id ? current : s));
  }};
};
const useTaskSpace = async id => ({spaceId:id, page:()=>mockPage, finish:async () => {
  console.log("finished", id);
  save((await listTaskSpaces()).filter(s => s.id !== id));
}});
const mockPage = {
  goto:async () => {
    if (process.env.SCENARIO === "takeover")
      save((await listTaskSpaces()).map(s => s.id === 5 ? {...s, ownership:"user"} : s));
    else if (process.env.SCENARIO !== "empty") throw Error("mock error");
  },
  url:async () => "https://www.douyin.com/video/2",
  evaluate:async () => process.env.SCENARIO === "challenge",
  events:async () => [
    {method:"Network.responseReceived",params:{requestId:2,response:{status:200,
      url:"https://www.douyin.com/aweme/v1/web/aweme/detail/"}}},
    {method:"Network.loadingFinished",params:{requestId:2}}
  ],
  cdp:async () => ({body:JSON.stringify({status_code:0,aweme_detail:{aweme_id:"2",video:{duration:1000}}})})
};
JS
/bin/cat
} | """ + '"' + shutil.which("node") + '" --input-type=module\n')
        ego.chmod(0o700)
        state = home / "spaces.json"
        state.write_text("[]")
        def media(work, scenario):
            args = ["media", work, tempfile.mkdtemp(dir=home)] if work else ["record"]
            return subprocess.run([sys.executable, "-IB", MODULE.with_name("douyin"), *args],
                env={"SHIYAN_HOME":str(home), "HOME":str(home), "PATH":str(home), "SCENARIO":scenario},
                text=True, capture_output=True)
        for _ in range(2):
            self.assertIn("mock error", media(None, "error").stderr)
        self.assertEqual(len(json.loads(state.read_text())), 1)
        self.assertFalse(history.files(home / "douyin" / "collections"))
        window = json.loads(state.read_text())
        self.assertIn("整批暂停", media("3", "challenge").stderr)
        self.assertIn("整批暂停", media(None, "error").stderr)
        state.write_text(json.dumps(window))
        self.assertIn("mock error", media(None, "error").stderr)
        self.assertEqual(json.loads(state.read_text()), window)
        state.write_text("[]")
        for _ in range(2):
            self.assertIn("mock error", media("1", "error").stderr)
        self.assertEqual(len(json.loads(state.read_text())), 1)
        previous = json.loads(state.read_text())
        self.assertIn("1", previous[0]["name"])
        self.assertIn("mock error", media("2", "error").stderr)
        self.assertIn("finished 6", media("2", "empty").stdout)
        self.assertEqual(json.loads(state.read_text()), previous)
        previous[0]["id"] = 4
        state.write_text(json.dumps(previous))
        unavailable = media("2", "empty")
        self.assertNotEqual(unavailable.returncode, 0)
        self.assertIn("finished 5", unavailable.stdout)
        self.assertEqual(json.loads(state.read_text()), previous)
        self.assertIn("已有收藏窗口", media("1", "empty").stderr)
        takeover = media("2", "takeover")
        self.assertIn("控制权已变更", takeover.stderr)
        self.assertNotIn("finished", takeover.stdout)
        self.assertEqual(json.loads(state.read_text())[-1]["ownership"], "user")
        self.assertNotIn("finished", media("3", "challenge").stdout)
        self.assertIn("整批暂停", media("4", "empty").stderr)
        self.assertEqual(json.loads(state.read_text())[-1]["ownership"], "agentDelegatedToUser")


if __name__ == "__main__":
    unittest.main()
