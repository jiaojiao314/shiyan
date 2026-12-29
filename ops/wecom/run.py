"""Preflight the active loopback reader before touching a share or the database."""
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

project = Path(__file__).resolve().parents[2]
production = Path.home() / ".local/share/shiyan-library"
root = Path(os.environ["SHIYAN_HOME"])
reader = root / "reader"


def require(ok, message):
    if not ok:
        sys.exit(message)


def lsof(*args):
    return subprocess.check_output(["/usr/sbin/lsof", "-nP", *args], text=True).strip()


def release_id():
    files = (project / "ops/wecom/release.txt").read_text().splitlines()
    return "2-" + hashlib.sha256(b"".join(hashlib.sha256((project / name).read_bytes()).digest()
                                       for name in files)).hexdigest()


def claim(args):
    # Keep just a directory identity, never article, chat or account data.
    base = root / "wecom"
    owner = base / ".active"
    active = os.path.lexists(owner)
    if args == ["plan"]:
        return active
    require(base.is_dir() and base.resolve() == base and base.stat().st_uid == os.getuid()
            and not base.stat().st_mode & 0o077, "企微收件各轮必须使用私有目录")
    dest = Path(args[1])
    require(dest.resolve(strict=True) == dest and base in dest.parents, "核对本轮材料目录")
    control = args[0] in ("begin", "release")
    # Standalone offline converter fixtures can use a direct file in a private
    # test library. Every production operation needs an active run.
    if not control and not active and root != production and dest.parent == base:
        return
    run_dir = base / dest.relative_to(base).parts[0]
    require(run_dir.is_dir() and (not control or run_dir == dest) and
            run_dir.stat().st_uid == os.getuid() and not run_dir.stat().st_mode & 0o077,
            "请使用本轮的私有目录")
    s = run_dir.stat()
    identity = f"{s.st_dev}:{s.st_ino}:{run_dir.name}"
    if args[0] == "begin":
        require(not active, "上轮企微仍占用桌面，请停止操作并核实在途任务")
        with owner.open("x", encoding="utf8") as f:
            f.write(identity)
        return
    require(active and not owner.is_symlink() and owner.is_file() and owner.read_text() == identity,
            "本轮未持有桌面，禁止操作或替其他轮解锁")
    if args[0] == "release":
        owner.unlink()


def run():
    args = sys.argv[1:]
    require(args == ["plan"] or len(args) == 2 and args[0] in ("begin", "release", "collect", "note", "close"),
            "用法 ./shiyan wecom plan | begin DIR | collect FILE | note FILE | close FILE | release DIR")
    require(root.is_absolute() and reader.resolve(strict=True) == reader and
            all(p.stat().st_uid == os.getuid() and not p.stat().st_mode & 0o077
                for p in (root, reader)), "需要本机私有拾研库")
    address = (reader / "preview.url").read_text().strip()
    match = re.fullmatch(r"http://127\.0\.0\.1:(\d+)/", address)
    require(match, "请先核对本机阅读服务")
    port = match[1]
    if root == production:
        require(port == "8787", "正式阅读端口不符")
    pid = lsof("-t", "-iTCP:"+port, "-sTCP:LISTEN")
    require(pid.isdigit() and pid == lsof("-t", "-a", "-p", pid, str(reader / "reader.sqlite"))
            and "n"+str(project / "reader") in lsof("-a", "-p", pid, "-d", "cwd", "-Fn").splitlines(),
            "阅读服务与工作区或原库不一致")
    # Never run a PATH candidate until it matches the active reader's executable.
    executable = shutil.which("node")
    require(executable and os.path.isabs(executable), "请按 .nvmrc 配置独立 Node 22 LTS")
    node = Path(executable).resolve(strict=True)
    require("n"+str(node) in lsof("-a", "-p", pid, "-d", "txt", "-Fn").splitlines(),
            "企微与阅读服务须使用同一个 Node 可执行文件")
    version = subprocess.check_output([node, "--version"], env={"PATH": "/usr/bin:/bin"}, text=True).strip()
    match = re.fullmatch(r"v22\.(\d+)\.\d+", version)
    require(match and int(match[1]) >= 22, "需要 Node 22 LTS（22.22.0 起），请按 .nvmrc 切换版本")
    conn = http.client.HTTPConnection("127.0.0.1", int(port), timeout=8)
    conn.request("HEAD", "/style.css")
    response = conn.getresponse()
    release = release_id()
    require(response.status == 200 and response.getheader("X-Shiyan-Wecom") == release,
            "企微收件版本不一致或阅读服务受限，未写入")
    conn.close()
    # The advisory lock serializes CLI imports. SQLite owns the short publish
    # transaction shared with the reader, including its Douyin watcher.
    fd = os.open(reader, os.O_RDONLY | os.O_DIRECTORY)
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if len(args) == 2:
        args[1] = os.path.abspath(args[1])
    active = claim(args)
    if args[0] in ("begin", "release"):
        print(json.dumps({"active": args[0] == "begin", "release": release}))
        return 0
    env = dict(os.environ, SHIYAN_NODE=str(node), SHIYAN_CONVERT=str(project / "capture/convert"),
               NODE_OPTIONS='--require="'+str(project / "ops/loopback.cjs")+'"',
               ASTRO_TELEMETRY_DISABLED="1", DO_NOT_TRACK="1")
    for name in ("SHIYAN_GUARD", "SHIYAN_ALLOW_LAN_LISTEN", "NODE_PATH"):
        env.pop(name, None)
    result = subprocess.run([node, "wecom.mjs", *args], cwd=project / "reader", env=env, pass_fds=(fd,),
                            stdout=subprocess.PIPE if args == ["plan"] else None)
    if args == ["plan"] and result.returncode == 0:
        print(json.dumps(dict(json.loads(result.stdout), active=active, release=release, node_version=version),
                         ensure_ascii=False))
    return result.returncode


if __name__ == "__main__":
    try:
        sys.exit(run())
    except BlockingIOError:
        sys.exit("企微收件正在执行，保留本轮材料，稍后查回执")
    except (OSError, ValueError, subprocess.SubprocessError, http.client.HTTPException):
        sys.exit("无法验证本机服务、库或运行环境，请先核查部署")
