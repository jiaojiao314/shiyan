"""Run against a fresh loopback reader. No existing library or browser profile."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

from playwright.sync_api import expect, sync_playwright

PROJECT = Path(__file__).resolve().parents[1]
CLI = PROJECT / "shiyan"


def reader(page, base):
    page.goto(base + "inbox.html", wait_until="networkidle")
    page.get_by_label("投放原件").set_input_files(PROJECT / "examples/starter.md")
    page.locator("[data-upload-queue]").get_by_role("link", name="打开阅读 ↗").click(timeout=30000)
    expect(page.locator("article.copy")).to_contain_text("排水时间")
    state = page.locator("#readState")
    expect(state).to_have_text("标为已读")
    state.click()
    expect(state).to_have_text("已读 · 标为未读")
    page.reload(wait_until="networkidle")
    expect(state).to_have_text("已读 · 标为未读")
    page.goto(base + "search.html", wait_until="networkidle")
    search = page.get_by_label("关键词")
    search.fill("排水时间")
    search.press("Enter")
    expect(page.locator("#results .state-pill")).to_have_text("已读")
    page.locator(".hit-best").click()
    expect(page.locator("mark.search-hit").first).to_have_text("排水时间")
    state.click()
    expect(state).to_have_text("标为已读")
    page.goto(base, wait_until="networkidle")
    expect(page.locator("article.hero [data-read-toggle]")).to_have_attribute("aria-pressed", "false")
    print("PASS 录入、阅读、重载、搜索定位及已读/未读状态")


def wecom(page, base, env):
    def run(*args):
        return json.loads(subprocess.check_output([CLI, "wecom", *args], env=env, timeout=30))

    plan = run("plan")
    assert plan["node_version"] == subprocess.check_output(["node", "-v"], env=env, text=True).strip()
    assert plan["node_version"].startswith("v22.")
    print("PASS 企微与阅读端共用", plan["node_version"])
    assert not plan["active"] and not plan["known"]
    # A different PATH must be rejected before the CLI executes that binary.
    other = Path(env["SHIYAN_HOME"]).parent / "other"
    other.mkdir()
    candidate = other / "node"
    candidate.write_text('#!/bin/sh\ntouch "$SHIYAN_HOME/unexpected-node"\n')
    candidate.chmod(0o700)
    mismatch = subprocess.run([CLI, "wecom", "plan"], env=dict(env, PATH=str(other) + ":" + env["PATH"]),
                              capture_output=True, text=True, timeout=30)
    assert mismatch.returncode != 0 and "同一个 Node" in mismatch.stderr
    assert not (Path(env["SHIYAN_HOME"]) / "unexpected-node").exists()
    folder = Path(env["SHIYAN_HOME"]) / "wecom" / "synthetic"
    folder.mkdir(parents=True)

    def send(action, data):
        file = folder / (action + ".json")
        file.write_text(json.dumps(data))
        return run(action, file)

    day = plan["now"][:10]
    claim = run("begin", folder)
    try:
        assert claim["active"]
        share = dict(group=plan["group"], shared=day, title="合成资料的来源",
                     url="https://example.org/synthetic", images=0,
                     body=["每一次核对都应当留下原始记录。" * 12, "检查证据需要核实来源和日期。" * 12])
        row = send("collect", share)
        assert (row["status"], row["grade"], row["state"]) == ("complete", "full", "ready")
        repeat = send("collect", share)
        assert repeat["event"] == row["event"] and not repeat["added"]
        note = dict(revision=row["revision"], title="从记录回到原件", lead="先检查日期。",
                    sections=[dict(heading="留档", body="保留原件。", quote="每一次核对都应当", block=0),
                              dict(heading="核验", body="核对日期。", quote="检查证据需要核实", block=1)],
                    counterexample="相同标题可能来自不同日期。", exercise="逐条回查两条引用。")
        saved = send("note", note)
        assert saved["added"]
        window = {k: plan[k] for k in ("group", "from", "prior")}
        window.update(until=plan["now"], status="covered", visible=1, missing=0, undated=0,
                      events=[row["event"]])
        closed = send("close", window)
        assert closed["through"] == plan["now"]
    finally:
        released = run("release", folder)
        assert not released["active"]
    after = run("plan")
    assert not after["active"]
    page.goto(base + "?day=" + day + "&inspect=1", wait_until="networkidle")
    page.locator("#daily-sources").get_by_text("个人深读 ↗").click()
    expect(page).to_have_url(base + row["revision"] + ".html?inspect=1#wecomNote")
    expect(page.locator("#wecomNote")).to_be_visible()
    page.get_by_text("对照原文 · 检查证据需要核实 ↗").click()
    expect(page.locator("#wecomOriginal #b1")).to_be_visible()
    expect(page).to_have_url(re.compile(r"[?]inspect=1#b1$"))
    print("PASS 企微 CLI 收件、去重、深读、关窗、释放与原文回链")


def main():
    if not __debug__:
        raise RuntimeError("Run browser checks without Python optimization")
    parser = argparse.ArgumentParser()
    parser.add_argument("--wecom", action="store_true", help="also exercise the WeCom CLI on the reader's Node 22 LTS")
    args = parser.parse_args()
    os.umask(0o077)
    tmp = Path(tempfile.mkdtemp(prefix="shiyan-browser-home-", dir=os.path.realpath(tempfile.gettempdir())))
    tmp.chmod(0o700)
    root = Path(tempfile.mkdtemp(prefix="library-", dir=tmp))
    root.chmod(0o700)
    try:
        env = dict(PATH=os.environ["PATH"], HOME=str(tmp), SHIYAN_USER_HOME=str(tmp), TMPDIR=str(tmp),
                   SHIYAN_HOME=str(root), PORT="0")
        subprocess.run([CLI, "init"], env=env, check=True)
        server = subprocess.Popen([CLI, "start"], env=env)
        try:
            address = root / "reader/preview.url"
            for _ in range(200):
                if address.exists() or server.poll() is not None:
                    break
                time.sleep(0.1)
            base = address.read_text().strip()
            assert re.fullmatch(r"http://127\.0\.0\.1:\d+/", base)
            with sync_playwright() as pw:
                browser = pw.chromium.launch(headless=True, chromium_sandbox=True)
                try:
                    page = browser.new_page(service_workers="block")
                    page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(base) else r.abort())
                    errors = []
                    page.on("pageerror", lambda error: errors.append(str(error)))
                    reader(page, base)
                    if args.wecom:
                        wecom(page, base, env)
                    assert not errors, errors
                finally:
                    browser.close()
        finally:
            server.terminate()
            server.wait(timeout=10)
    finally:
        import shutil
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
