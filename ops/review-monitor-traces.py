"""Retrospective, offline audit of recorded glucose-agent sessions. Writes private CSVs."""

import argparse
import bisect
import csv
import json
import math
import os
import re
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

MIN = 60_000
TZ = timezone(timedelta(hours=8))
THERAPY = {
    "aaps_bolus",
    "aaps_extended_bolus",
    "aaps_cancel_extended_bolus",
    "aaps_temp_basal_percent",
    "aaps_temp_basal_absolute",
    "aaps_cancel_temp_basal",
    "aaps_temp_target",
}
READ = {"read_goal_observation", "read_patient_snapshot"}
AUDIT = {
    "executed": "succeeded",
    "success": "succeeded",
    "rejected": "failed",
    "failed": "failed",
    "error": "failed",
}


def nearby_value(target, times, points):
    i = bisect.bisect_left(times, target)
    nearest = min(times[max(0, i - 1) : i + 1], key=lambda at: abs(target - at))
    return round(points[nearest], 2) if abs(nearest - target) <= 5 * MIN else ""


def treatment_count(a, b, kind, windows, reported):
    covered = sum(
        max(0, min(b, y) - max(a, x)) for x, y, state, *_ in windows if state == "ok"
    )
    return (
        sum(a <= at <= b and kind in kinds for at, kinds in reported.items())
        if covered >= b - a
        else ""
    )


def stamp(value):
    if isinstance(value, (float, int)) and math.isfinite(value):
        return value
    if isinstance(value, str):
        try:
            dt = datetime.fromisoformat(value)
            if dt.tzinfo:
                return round(dt.timestamp() * 1000)
        except ValueError:
            pass


def iso(t):
    return (
        datetime.fromtimestamp(t / 1000, TZ).isoformat(timespec="seconds") if t else ""
    )


def load(path, default=None):
    return json.loads(path.read_text()) if path.is_file() else default


def save(path, rows, keys):
    with path.open("w", newline="", encoding="utf-8-sig") as stream:
        writer = csv.DictWriter(stream, fieldnames=keys, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)


def as_mmol(value, unit):
    if not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        return None
    unit = str(unit).lower()
    if unit in ("mg/dl", "mgdl"):
        return value / 18
    if unit in ("mmol/l", "mmol"):
        return value


def sample(result, now):
    h = result.get("glucoseHistory") or {}
    if h:
        p = h.get("latest") or {}
        basis = h.get("timeBasis")
        valid = h.get("status") == "available" and basis in ("sampled", "simulation")
        clock = stamp(result.get("asOf")) if basis == "simulation" else now
        at, val = stamp(p.get("at")), as_mmol(p.get("mmolL"), h.get("unit"))
    else:
        h = (result.get("facts") or {}).get("cgm") or {}
        p = h.get("current") or {}
        at, val, clock = (
            stamp(p.get("at")),
            as_mmol(p.get("value"), h.get("units")),
            now,
        )
        if not at and isinstance(result.get("recentGlucose"), list):
            samples = [
                (stamp(p.get("date")), as_mmol(p.get("sgv"), p.get("units", "mg/dL")))
                for p in result["recentGlucose"]
                if p.get("isValid") is not False and p.get("type", "sgv") == "sgv"
            ]
            at, val = max(((a, v) for a, v in samples if a and v), default=(None, None))
        basis, valid = "sampled", True
    fresh = bool(valid and clock and at and val and 0 <= clock - at <= 15 * MIN)
    return (at, val, fresh, basis)


def agents(root):
    private = root / "private"
    dep = load(root / "ops/native-externals.json")
    managed = private / "managed-native"
    names = load(managed / "names.json", {}).get("agents", {})
    for a in dep["agents"]:
        home = root / a["home"]
        if (home / "sessions").is_dir():
            yield "当前", a["workspaceId"], names.get(a["id"], a["name"]), home
    for base, kind in [(managed, "当前"), (private / "deleted-native", "归档")]:
        for p in sorted(base.glob("*/agent.json")):
            a = load(p)
            yield kind, a["workspaceId"], names.get(p.parent.name, a["name"]), p.parent
    for p in sorted((private / "state").rglob("goal.json")):
        if (p.parent / "dsh/sessions").is_dir():
            yield (
                "旧调度器",
                "历史-" + p.parent.name[:8],
                p.parent.name[:8],
                p.parent / "dsh",
            )


def parse_file(file, kind, ws, label, cutoff, audit, read_tools=READ):
    rows, calls = {}, {}
    for line in file.open():
        try:
            e = json.loads(line)
        except json.JSONDecodeError:
            if line.endswith("\n"):
                raise
            break  # An active append may leave a partial final line.
        typ, d, t = e["type"], e.get("data", {}), e.get("time")
        if not t or t > cutoff:
            continue
        n = d.get("turn")
        if typ == "turn/start":
            rows[n] = {
                "scope": kind,
                "ws": ws,
                "agent": label,
                "session": file.parent.name,
                "turn": n,
                "at": t,
                "end": None,
                "status": "未结束",
                "source": "",
                "saw": [],
                "actions": [],
                "wake": None,
                "wake_errors": 0,
                "read_ms": [],
                "reads": 0,
                "links": [],
                "blockers": set(),
                "receipt_queries": 0,
            }
        if typ == "user/message" and rows:
            source = d.get("source", {}).get("kind")
            row = next(reversed(rows.values()))
            if source in ("user", "sweet-glucose", "schedule"):
                row["source"] = source
        if n not in rows:
            continue
        row = rows[n]
        if typ == "turn/end":
            row.update(end=t, status=(d.get("reason") or {}).get("kind", "未知"))
        if typ == "tool/call":
            k = d["name"]
            arguments = d.get("arguments")
            if isinstance(arguments, str):
                try:
                    arguments = json.loads(arguments)
                except ValueError:
                    arguments = None
            calls[d["callId"]] = (
                k,
                t,
                arguments if isinstance(arguments, dict) else {},
            )
            if k in THERAPY:
                row["actions"].append(
                    {
                        "key": d["callId"],
                        "tool": k,
                        "at": t,
                        "id": "",
                        "status": "缺少返回",
                    }
                )
            continue
        if typ == "assistant/message":
            # Only visible final text, never reasoning. Keywords are documentation evidence only.
            msg = d.get("message") or {}
            if msg.get("stopReason") == "toolUse":
                continue
            txt = " ".join(
                b.get("text", "")
                for b in msg.get("content", [])
                if b.get("type") == "text"
            )
            for name, pattern in [
                ("在效胰岛素", "IOB|在效胰岛素|活性胰岛素"),
                ("离线或断连", "离线|断连|未连接"),
                ("数据过期或缺测", "过期|缺测|无新读数|未更新"),
                ("回落或下降", "回落|下降"),
                ("待核对回执", "待确认|未确认|待核对|未核实"),
            ]:
                if re.search(pattern, txt, re.IGNORECASE):
                    row["blockers"].add(name)
        if typ != "tool/result":
            continue
        m = d["message"]
        k, called, args = calls.get(m.get("toolCallId"), ("", t, {}))
        if k not in READ | THERAPY | {"aaps_get_operation_status", "set_next_wake"}:
            continue
        try:
            data = json.loads(
                next(x["text"] for x in m["content"] if x["type"] == "text")
            )
            if not isinstance(data, dict):
                data = {}
        except (StopIteration, ValueError, KeyError):
            data = {}
        if k in read_tools:
            row["reads"] += 1
            row["read_ms"].append(t - called)
            at, val, fresh, basis = sample(data, t)
            if fresh:
                row["saw"].append((t, at, val, basis))
            dev = data.get("deviceStatus") or data.get("device") or {}
            if dev:
                row["links"].append(dev.get("connection", "unknown"))
        if k in THERAPY:
            for action in reversed(row["actions"]):
                if action["key"] == m["toolCallId"]:
                    action.update(
                        id=data.get("operationId") or "",
                        status=data.get("status", "工具错误"),
                    )
                    break
        if k == "aaps_get_operation_status":
            row["receipt_queries"] += 1
            oid = data.get("operationId")
            if (
                oid
                and oid == args.get("operationId")
                and (data.get("data") or {}).get("source") == "relay_audit_receipt"
                and data.get("status") in ("succeeded", "failed")
            ):
                audit[ws, oid].add(data["status"])
        if k == "set_next_wake":
            group = data.get("group") or {}
            if data.get("scheduled") is True:
                ats = [
                    v["at"]
                    for v in group.get("conditions", [])
                    if isinstance(v.get("at"), (int, float))
                ]
                row["wake"] = min(ats) if ats else None
            elif data.get("scheduled") is False:
                row["wake"] = None
            else:
                row["wake_errors"] += 1
    return list(rows.values())


def intervals(points, above=True):
    run = []
    for at, val in sorted(points.items()):
        outside = val > 10 if above else val < 3.9
        if run and (at - run[-1][0] > 15 * MIN or not outside):
            if run[-1][0] - run[0][0] >= 15 * MIN:
                yield run
            run = []
        if outside:
            run.append((at, val))
    if run and run[-1][0] - run[0][0] >= 15 * MIN:
        yield run


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument(
        "directory",
        type=Path,
        help="private output directory with optional source-<workspace>.json exports",
    )
    ap.add_argument("--until", required=True, help="ISO 8601 timestamp with zone")
    ap.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    args = ap.parse_args()
    cutoff = stamp(args.until)
    if not cutoff:
        ap.error("cutoff needs an explicit zone")
    os.umask(0o077)
    out = args.directory
    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    audit = defaultdict(set)
    sources = {}
    feeds = {}
    wsnames = {}
    for p in (args.root / "private/managed-native/workspaces").glob("*.json"):
        wsnames[p.stem] = load(p).get("name") or p.stem
    for p in out.glob("source-*.json"):
        s = load(p)
        ws = s["workspace"]
        feeds[ws] = s
        points = {}
        conflicting = set()
        for at, val in s["samples"]:
            if at > cutoff:
                continue
            if at in points and points[at] != val:
                conflicting.add(at)
            points[at] = val
        for at in conflicting:
            points.pop(at)
        sources[ws] = points
        for at, oid, act in s["audit"]:
            if at <= cutoff and act in AUDIT:
                audit[ws, oid].add(AUDIT[act])
    sessions = []
    rows = []
    actions = []
    totals = []
    for kind, ws, label, home in agents(args.root):
        for f in sorted((home / "sessions").rglob("session.v4.jsonl")):
            session_rows = parse_file(f, kind, ws, label, cutoff, audit)
            sessions.append((kind, ws, label, f.parent.name, session_rows))
            rows.extend(session_rows)
    for kind, ws, label, sid, group in sessions:
        last = None
        counts = Counter()
        for r in group:
            r["workspace"] = wsnames.get(ws, ws)
            r["start"] = iso(r["at"])
            r["finish"] = iso(r["end"])
            r["fresh"] = int(bool(r["saw"]))
            r["high"] = int(any(val > 10 for _, _, val, _ in r["saw"]))
            r["low"] = int(any(val < 3.9 for _, _, val, _ in r["saw"]))
            r["peak"] = (
                round(max((val for _, _, val, _ in r["saw"]), default=0), 2)
                if r["saw"]
                else ""
            )
            r["gap_min"] = round((r["at"] - last["at"]) / MIN, 1) if last else ""
            r["late_min"] = ""
            if last and last["wake"] and ws != "sim" and kind != "旧调度器":
                r["late_min"] = round(max(0, r["at"] - last["wake"]) / MIN, 1)
            last = r
            r["read_wait_s"] = (
                round(max(r["read_ms"]) / 1000, 1) if r["read_ms"] else ""
            )
            r["wake_at"] = iso(r["wake"])
            r["pump"] = ",".join(sorted(set(r["links"])))
            r["visible_context"] = "、".join(sorted(r["blockers"]))
            for act in r["actions"]:
                states = audit.get((ws, act["id"]), set()) if act["id"] else set()
                if len(states) == 1:
                    status = next(iter(states))
                elif len(states) > 1:
                    status = "回执冲突"
                elif act["status"] == "failed":
                    status = "提交失败或拒绝"
                else:
                    status = "无匹配终态"
                act.update(
                    confirmed=status,
                    ws=ws,
                    session=sid,
                    turn=r["turn"],
                    agent=label,
                    tool_time=iso(act["at"]),
                )
                actions.append(act)
            r["commands"] = len(r["actions"])
            r["receipts"] = "、".join(a["confirmed"] for a in r["actions"])
            terminal = {a["confirmed"] for a in r["actions"]}
            if not r["fresh"]:
                r["assessment"] = "本轮所查工具未留新鲜采样证据" + (
                    "；有治疗工具调用，优先核查依据" if r["commands"] else ""
                )
            elif not r["high"]:
                r["assessment"] = (
                    "见低值，需核对保护措施和复查"
                    if r["low"]
                    else "本轮新鲜采样未见高低值"
                )
            elif terminal:
                r["assessment"] = "见高值且有治疗调用；" + (
                    "存在失败、拒绝或未核实，需复核设备"
                    if terminal - {"succeeded"}
                    else "有成功回执，需对照实际输注"
                )
            elif "offline" in r["links"]:
                r["assessment"] = "见高值，设备离线记录与观察决定需一起复核"
            elif r["blockers"]:
                r["assessment"] = "见高值后观察；核对正文所述在效量、走势或证据缺口"
            else:
                r["assessment"] = (
                    "见高值后未发命令；可见正文缺少所检索的等待依据，列为人工复核候选"
                )
            if r["wake_errors"]:
                r["assessment"] += "；登记复查曾报错"
            counts.update(
                turns=1,
                fresh=r["fresh"],
                high=r["high"],
                high_no_write=int(r["high"] and not r["commands"]),
                offline=int("offline" in r["links"]),
                writes=r["commands"],
                wake_errors=r["wake_errors"],
                late30=int(isinstance(r["late_min"], float) and r["late_min"] >= 30),
            )
        totals.append(
            dict(
                scope=kind,
                ws=ws,
                agent=label,
                session=sid,
                start=iso(group[0]["at"]) if group else "",
                finish=iso(group[-1]["at"]) if group else "",
                **counts,
            )
        )
    legacy_runs = []
    for file in sorted((args.root / "private/state").rglob("goal.json")):
        for r in load(file).get("runs", []):
            at = r.get("startedAt")
            if not at or at > cutoff:
                continue
            facts = r.get("decisionFacts") or {}
            p, val, fresh, _ = sample({"facts": facts}, stamp(facts.get("asOf")) or at)
            legacy_runs.append(
                {
                    "store": file.parent.name[:8],
                    "run": r.get("id"),
                    "session": r.get("sessionId"),
                    "start": iso(at),
                    "finish": iso(r.get("finishedAt")),
                    "status": r.get("status"),
                    "scheduled": iso(r.get("scheduledAt")),
                    "cgm_at": iso(p),
                    "mmolL": round(val, 2) if val else "",
                    "fresh_at_snapshot": int(fresh),
                    "logged_actions": len(r.get("simulationActions") or []),
                }
            )
    save(
        out / "legacy-runs.csv",
        legacy_runs,
        [
            "store",
            "run",
            "session",
            "scheduled",
            "start",
            "finish",
            "status",
            "cgm_at",
            "mmolL",
            "fresh_at_snapshot",
            "logged_actions",
        ],
    )
    episodes = []
    lows = []
    for ws, points in sources.items():
        if not points:
            continue
        relevant = [r for r in rows if r["ws"] == ws and r["scope"] != "旧调度器"]
        if not relevant:
            continue
        first = min(r["at"] for r in relevant)
        last = max(r["end"] or r["at"] for r in relevant)
        obs = sorted(
            (t, at, r["session"], r["turn"], val)
            for r in relevant
            for t, at, val, basis in r["saw"]
            if basis == "sampled"
        )
        wsacts = [a for a in actions if a["ws"] == ws]
        times = sorted(points)

        reported = {}
        for entry in feeds[ws].get("treatments", []):
            reported.setdefault(entry[0], set()).update(entry[1:])

        treatment_windows = feeds[ws].get("treatmentWindows", [])

        for action in wsacts:
            at = action["at"]
            before = bisect.bisect_right(times, at) - 1
            action["bg_before"] = (
                round(points[times[before]], 2)
                if before >= 0 and at - times[before] <= 15 * MIN
                else ""
            )
            for window in (30, 60):
                action["bg_after_" + str(window)] = nearby_value(
                    at + window * MIN, times, points
                )
            action["other_commands_60m"] = (
                sum(at < x["at"] <= at + 60 * MIN for x in wsacts)
                if at + 60 * MIN <= cutoff
                else ""
            )
            action["carb_records_60m"] = treatment_count(
                at, at + 60 * MIN, "carbs", treatment_windows, reported
            )
        window_points = {t: v for t, v in points.items() if first <= t <= last}
        for above in (True, False):
            for run in intervals(window_points, above):
                a, b = run[0][0], run[-1][0]
                reviews = [
                    o
                    for o in obs
                    if a <= o[0] <= b
                    and a <= o[1] <= b
                    and (o[4] > 10 if above else o[4] < 3.9)
                ]
                cmds = [x for x in wsacts if a <= x["at"] <= b]
                start_turns = sum(a <= r["at"] <= b for r in relevant)
                ev = {
                    "workspace": wsnames.get(ws, ws),
                    "start": iso(a),
                    "finish": iso(b),
                    "minutes": round((b - a) / MIN, 1),
                    "n": len(run),
                    "peak": round(max(v for _, v in run), 2),
                    "nadir": round(min(v for _, v in run), 2),
                    "turns": start_turns,
                    "first_fresh_min": round((reviews[0][0] - a) / MIN, 1)
                    if reviews
                    else "",
                    "first_review": reviews[0][2] + "#" + str(reviews[0][3])
                    if reviews
                    else "",
                    "commands": len(cmds),
                    "verified": sum(c["confirmed"] == "succeeded" for c in cmds),
                    "failed": sum(c["confirmed"] == "failed" for c in cmds),
                    "not_submitted": sum(
                        c["confirmed"] == "提交失败或拒绝" for c in cmds
                    ),
                    "unresolved": sum(c["confirmed"] == "无匹配终态" for c in cmds),
                }
                for window in (30, 60):
                    target = b + window * MIN
                    ev["bg_after_" + str(window)] = nearby_value(target, times, points)
                for kind in ("insulin", "basal", "carbs"):
                    ev[kind + "_records"] = treatment_count(
                        a, b, kind, treatment_windows, reported
                    )
                (episodes if above else lows).append(ev)
    save(
        out / "turns.csv",
        rows,
        [
            "scope",
            "workspace",
            "agent",
            "session",
            "turn",
            "start",
            "finish",
            "status",
            "source",
            "reads",
            "fresh",
            "high",
            "low",
            "peak",
            "pump",
            "commands",
            "receipts",
            "receipt_queries",
            "wake_at",
            "wake_errors",
            "gap_min",
            "late_min",
            "read_wait_s",
            "assessment",
            "visible_context",
        ],
    )
    save(
        out / "sessions.csv",
        totals,
        [
            "scope",
            "ws",
            "agent",
            "session",
            "start",
            "finish",
            "turns",
            "fresh",
            "high",
            "high_no_write",
            "offline",
            "writes",
            "wake_errors",
            "late30",
        ],
    )
    save(
        out / "actions.csv",
        actions,
        [
            "ws",
            "agent",
            "session",
            "turn",
            "tool_time",
            "tool",
            "id",
            "status",
            "confirmed",
            "bg_before",
            "bg_after_30",
            "bg_after_60",
            "other_commands_60m",
            "carb_records_60m",
        ],
    )
    save(
        out / "episodes.csv",
        episodes,
        [
            "workspace",
            "start",
            "finish",
            "minutes",
            "n",
            "peak",
            "turns",
            "first_fresh_min",
            "first_review",
            "commands",
            "verified",
            "failed",
            "not_submitted",
            "unresolved",
            "bg_after_30",
            "bg_after_60",
            "insulin_records",
            "basal_records",
            "carbs_records",
        ],
    )
    save(
        out / "low-episodes.csv",
        lows,
        [
            "workspace",
            "start",
            "finish",
            "minutes",
            "n",
            "nadir",
            "turns",
            "first_fresh_min",
            "first_review",
            "commands",
            "verified",
            "failed",
            "not_submitted",
            "unresolved",
            "bg_after_30",
            "bg_after_60",
            "insulin_records",
            "basal_records",
            "carbs_records",
        ],
    )
    print(
        "session files",
        len(sessions),
        "turns",
        len(rows),
        "treatment calls",
        len(actions),
        "high intervals",
        len(episodes),
    )


if __name__ == "__main__":
    main()
