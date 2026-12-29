#!/usr/bin/env python3
"""Store complete Douyin collection snapshots and compare them by Shanghai date."""
from datetime import date, datetime, time, timedelta
import fcntl
import hashlib
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from zoneinfo import ZoneInfo

SHANGHAI = ZoneInfo("Asia/Shanghai")


def private_store():
    home = Path(os.environ.get("SHIYAN_HOME", ""))
    marker = home / ".shiyan-local"
    if (not home.is_absolute() or home.resolve(strict=True) != home
            or home.stat().st_uid != os.getuid() or home.stat().st_mode & 0o077
            or marker.is_symlink() or not marker.is_file()
            or marker.read_text() != "shiyan-local-v1\n"):
        raise ValueError("请先初始化拾研私有数据目录")
    store = home / "douyin" / "collections"
    for folder in (store.parent, store):
        folder.mkdir(mode=0o700, exist_ok=True)
        if folder.is_symlink() or folder.stat().st_uid != os.getuid() or folder.stat().st_mode & 0o077:
            raise ValueError("抖音目录必须是本人私有目录，不能使用链接")
    return store


def timestamp(value):
    if not isinstance(value, str):
        raise ValueError("采集时间必须是带时区的 ISO 格式")
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if moment.tzinfo is None:
        raise ValueError("采集时间缺少时区")
    return moment.astimezone(SHANGHAI)


def normalize(raw):
    if not isinstance(raw, dict) or raw.get("complete") is not True:
        raise ValueError("只接受已读到末页的完整收藏快照")
    if not isinstance(raw.get("account"), str) or not raw["account"].strip():
        raise ValueError("快照缺少账号标识")
    start, end = timestamp(raw.get("started_at")), timestamp(raw.get("finished_at"))
    if end < start:
        raise ValueError("结束时间早于开始时间")
    if not isinstance(raw.get("items"), list):
        raise ValueError("快照缺少作品列表")
    ids, items = set(), []
    for item in raw["items"]:
        fields = ("id", "title", "author", "kind")
        if not isinstance(item, dict) or not all(isinstance(item.get(k), str) for k in fields):
            raise ValueError("作品缺少 id、title、author 或 kind 字符串")
        if not item["id"].strip() or item["id"] in ids:
            raise ValueError("空作品 ID 或重复作品 ID")
        ids.add(item["id"])
        items.append({k: item[k] for k in fields})
    return dict(account=raw["account"], started_at=start.isoformat(), finished_at=end.isoformat(),
                complete=True, items=items)


def files(store):
    paths = []
    for folder in store.glob("????-??-??"):
        if folder.is_symlink() or not folder.is_dir():
            raise ValueError("收藏日期目录不可用")
        for path in folder.glob("*.json"):
            if path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1:
                raise ValueError("收藏快照必须是普通文件，不能使用链接")
            paths.append(path)
    return sorted(paths)


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def record(store, raw):
    snap = normalize(raw)
    start, end = timestamp(snap["started_at"]), timestamp(snap["finished_at"])
    path = store / start.date().isoformat() / (start.strftime("%H%M%S%f") + ".json")
    store.mkdir(parents=True, exist_ok=True, mode=0o700)
    with os.fdopen(os.open(store / ".lock", os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        paths = files(store)
        if paths and load(paths[0])["account"] != snap["account"]:
            raise ValueError("登录账号与已保存的基线不同，已停止写入")
        if path.exists():
            if load(path) != snap:
                raise ValueError("同一开始时间已有不同的完整快照")
            return path
        previous = next((p for p in reversed(paths) if p < path), None)
        following = next((p for p in paths if p > path), None)
        if ((previous and timestamp(load(previous)["finished_at"]) > start)
                or (following and timestamp(load(following)["started_at"]) < end)):
            raise ValueError("采集区间重叠，无法确定两次收藏列表的先后")
        path.parent.mkdir(exist_ok=True, mode=0o700)
        with NamedTemporaryFile("w", dir=path.parent, delete=False, encoding="utf-8") as tmp:
            try:
                json.dump(snap, tmp, ensure_ascii=False)
                tmp.flush()
                os.fsync(tmp.fileno())
                os.replace(tmp.name, path)
            finally:
                Path(tmp.name).unlink(missing_ok=True)
    return path


def retained_kind(store, work):
    # A collection snapshot is immutable. Only use matching, content-addressed
    # originals as evidence for the type, never to infer a collection date.
    if not (work.isascii() and work.isdigit() and len(work) <= 22):
        return None
    folder = store.parent / "originals" / work
    if folder.parent.is_symlink() or folder.is_symlink():
        return None
    kinds = set()
    routes = {"原生长文": "article", "图文": "note", "视频": "video"}
    for file in folder.glob("*/original.json"):
        if file.parent.is_symlink() or file.is_symlink() or not file.is_file() or file.stat().st_nlink != 1:
            continue
        raw = file.read_bytes()
        if hashlib.sha256(raw).hexdigest() != file.parent.name:
            continue
        original = json.loads(raw)
        route = routes.get(original.get("kind"))
        if route and original.get("id") == work and original.get("work_url") == f"https://www.douyin.com/{route}/{work}":
            kinds.add(original["kind"])
    return next(iter(kinds)) if len(kinds) == 1 else ("待核实" if kinds else None)


def report(store, day):
    start = datetime.combine(date.fromisoformat(day), time.min, SHANGHAI)
    if start.date().isoformat() != day:
        raise ValueError("请输入 YYYY-MM-DD 格式的上海日期")
    end = start + timedelta(days=1)
    paths = files(store)
    result = dict(date=day, timezone="Asia/Shanghai", account=None, baseline=None,
                  coverage="unobserved", windows=[], confirmed=[], boundary_estimates=[],
                  cross_day_unassigned=[], notes=[], kind_counts={"视频": 0, "图文": 0, "原生长文": 0, "待核实": 0})
    if not paths:
        result["notes"].append("当前没有完整快照。")
        return result
    baseline = normalize(load(paths[0]))
    result.update(account=baseline["account"], baseline=baseline["started_at"])
    if timestamp(baseline["started_at"]) >= end:
        result["notes"].append("首次基线在目标日期之后，历史条目的收藏日期未知。")
        return result

    # Include the surrounding samples to show any gap across either date boundary.
    first = next((i for i, p in enumerate(paths) if p.parent.name >= day), len(paths))
    after = next((i for i, p in enumerate(paths[first:], first)
                  if p.parent.name >= end.date().isoformat()), len(paths))
    samples = [normalize(load(p)) for p in paths[max(0, first - 1):after + 1]]
    if any(s["account"] != baseline["account"] for s in samples):
        raise ValueError("收藏快照账号与基线不一致，无法比较")

    def near_midnight(sample, boundary):
        return (timestamp(sample["started_at"]) >= boundary and
                timestamp(sample["finished_at"]) <= boundary + timedelta(minutes=10))

    if all(any(near_midnight(s, bound) for s in samples) for bound in (start, end)):
        result["coverage"] = "midnight_snapshots"
    elif samples and timestamp(samples[-1]["finished_at"]) >= start:
        result["coverage"] = "partial"

    for previous, current in zip(samples, samples[1:]):
        lower = timestamp(previous["started_at"])
        upper = timestamp(current["finished_at"])
        if upper < start or lower >= end:
            continue
        previous_ids = {item["id"] for item in previous["items"]}
        additions = [item for item in current["items"] if item["id"] not in previous_ids]
        if lower >= start and upper < end:
            group = "confirmed"
        elif lower >= start and near_midnight(current, end):
            group = "boundary_estimates"
        elif upper.date() - timedelta(days=1) == start.date() and lower < end <= upper:
            group = "cross_day_unassigned"
        else:
            group = None
        window = dict(from_time=lower.isoformat(), to_time=upper.isoformat())
        result["windows"].append({**window, "classification": group or "overlapping_other_dates",
                                  "added_count": len(additions)})
        if group:
            result[group].extend({**item, **window} for item in additions)
    if result["coverage"] != "midnight_snapshots":
        result["notes"].append("至少一个零点边界缺失、采集超过零点十分钟或尚未开始记录，只能覆盖所列观测区间。")
    result["notes"].append("confirmed 是两次完整快照均落在该日时出现的新增；boundary_estimates 是在次日零点后十分钟内完成采集的边界估计，极早次日收藏也可能计入。")
    result["notes"].append("cross_day_unassigned 的观测区间跨日且边界不完整，单列于首次观察日期的前一份日报，不能确定收藏日。基线已有作品不算新增，两次采集之间收藏又取消的作品可能无法发现。")
    # A removal and re-addition in the same day produces one report entry per video.
    seen = set()
    for group in ("confirmed", "boundary_estimates", "cross_day_unassigned"):
        unique = []
        for item in result[group]:
            if item["id"] not in seen:
                seen.add(item["id"])
                kind = retained_kind(store, item["id"])
                if kind and kind != item["kind"]:
                    item["snapshot_kind"], item["kind"] = item["kind"], kind
                counts = result["kind_counts"]
                counts[item["kind"] if item["kind"] in counts else "待核实"] += 1
                unique.append(item)
        result[group] = unique
    return result
