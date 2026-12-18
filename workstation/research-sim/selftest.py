#!/usr/bin/env python3
"""End-to-end self test for research-sim; all generated data stays in OS temp.

Run:  python -B workstation/research-sim/selftest.py [--keep]

It calls bootstrap, executes pilot -> stage1 -> stage2 in temporary project
roots and verifies counts, immutable reuse, stop/resume, corruption handling,
temporary-file ignoring and deterministic re-generation. It never invokes a
real model, GPU, CUDA, network or the real research directory.
"""
from __future__ import annotations

import csv
import hashlib
import json
import math
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import bootstrap as B  # noqa: E402

MODEL = "Qwen3-0.6B-Base"
DTYPE = "bf16"
TAG = "v1"
SPLIT = "explore"
ALL_SUBTASKS = ("history", "recall", "layers", "select", "retrieval")
NATURAL_FIELDS = ("doc", "condition", "n", "full_loss", "loss", "delta", "kl")
RETRIEVAL_FIELDS = ("pair", "variant", "condition", "margin", "correct", "clue_visible")
CHECKS = []


def check(condition, label):
    if not condition:
        raise AssertionError("FAILED: " + label)
    CHECKS.append(label)
    print("PASS " + label)


def sha_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha_file(path):
    return sha_bytes(Path(path).read_bytes())


def state(path):
    st = os.stat(path)
    return (sha_file(path), st.st_mtime_ns, st.st_size)


def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def run_root(dest):
    return Path(dest) / "results" / MODEL / DTYPE / TAG / SPLIT


def snapshot(root, exclude=()):
    out = {}
    root = Path(root)
    if not root.exists():
        return out
    for path in sorted(root.rglob("*")):
        if path.is_file():
            rel = path.relative_to(root).as_posix()
            if rel in exclude:
                continue
            out[rel] = state(path)
    return out



def is_scratch_name(name):
    if name.startswith("."):
        return True
    lower = name.lower()
    if lower.endswith("tmp"):
        return True
    return any(part in ("tmp", "part", "partial", "bak") for part in lower.split("."))


def items_for(runroot, subtask):
    by = Path(runroot) / subtask / "by_item"
    if not by.is_dir():
        return {}
    out = {}
    for entry in by.iterdir():
        if not entry.is_file():
            continue
        name = entry.name
        if is_scratch_name(name) or not name.endswith(".json"):
            continue
        out[name[:-5]] = load(entry)
    return out


def item_paths_for(runroot, subtask):
    by = Path(runroot) / subtask / "by_item"
    if not by.is_dir():
        return {}
    out = {}
    for entry in by.iterdir():
        if not entry.is_file():
            continue
        name = entry.name
        if is_scratch_name(name) or not name.endswith(".json"):
            continue
        out[name[:-5]] = entry
    return out


def row_count(runroot, subtask):
    return sum(len(rows) for rows in items_for(runroot, subtask).values())


def csv_rows(path):
    with open(path, "r", encoding="utf-8", newline="") as handle:
        return list(csv.DictReader(handle))


def run_sim(dest, args, attempt, extra_env=None):
    env = os.environ.copy()
    env.pop("KV_SIM_STOP_AFTER", None)
    env.pop("KV_SIM_DELAY_MS", None)
    if attempt is None:
        env.pop("DSH_RESEARCH_ATTEMPT_ID", None)
    else:
        env["DSH_RESEARCH_ATTEMPT_ID"] = attempt
    if extra_env:
        env.update(extra_env)
    cmd = [sys.executable, "-B", str(Path(dest) / "scripts" / "run_experiment.py")] + list(args)
    return subprocess.run(cmd, cwd=str(dest), env=env, capture_output=True, text=True,
                          encoding="utf-8", errors="replace", timeout=180)


def expect(res, code, label):
    if res.returncode != code:
        raise AssertionError("%s: expected exit %d, got %d\nstdout=%s\nstderr=%s" %
                             (label, code, res.returncode, res.stdout, res.stderr))
    return res


def stdout_record(res):
    lines = [line for line in res.stdout.splitlines() if line.strip()]
    if not lines:
        raise AssertionError("runner stdout did not contain the summary record")
    return json.loads(lines[-1])


def read_plan_manifest(dest):
    plan = load(Path(dest) / "work" / "plan-Qwen3-0.6B-Base-explore.json")
    manifest = load(Path(dest) / "data" / "v1" / "manifest.json")
    return plan, manifest


def check_bootstrap_result(dest, via_cli=False):
    dest = Path(dest)
    plan_path = dest / "work" / "plan-Qwen3-0.6B-Base-explore.json"
    manifest_path = dest / "data" / "v1" / "manifest.json"
    check(plan_path.is_file() and manifest_path.is_file(), "bootstrap generated plan and manifest")
    check((dest / "scripts" / "protocol.py").is_file() and (dest / "scripts" / "run_experiment.py").is_file(),
          "bootstrap copied both scripts")
    check((dest / "RUN.md").is_file(), "bootstrap copied RUN.md")
    plan, manifest = read_plan_manifest(dest)
    manifest_raw = manifest_path.read_bytes()
    check(plan["data"] == sha_bytes(manifest_raw), "plan.data equals real manifest file SHA-256 (%s)" % plan["data"])
    check(plan["model"] == MODEL and plan["split"] == SPLIT, "plan model/split")
    check(plan["implementation"]["protocol.py"] == sha_file(dest / "scripts" / "protocol.py"),
          "plan implementation protocol.py hash is real")
    check(plan["implementation"]["run_experiment.py"] == sha_file(dest / "scripts" / "run_experiment.py"),
          "plan implementation run_experiment.py hash is real")
    check(plan["protocol"]["seed"] == 20261216, "seed 20261216")
    check(plan["protocol"]["distances"] == [64, 384, 1024, 2560], "distances [64,384,1024,2560]")
    suites = plan["protocol"]["suites"]
    check(suites["history"] == ["A", "R128", "R512", "R1024", "R2048"], "history has 5 conditions")
    check(suites["layers"] == ["A", "B"] + ["L%02d" % i for i in range(1, 29)], "layers has 30 conditions A,B,L01..L28")
    check(suites["select"] == ["A", "B", "C", "D17", "D41", "D89", "E", "F", "G"], "select has 9 conditions")
    check(suites["recall"] == ["A", "B"], "recall has 2 conditions")
    check(suites["retrieval"] == suites["select"], "retrieval has 9 conditions")
    counts = plan["counts"]
    expected = {"history": (32, 160), "layers": (32, 960), "select": (32, 288), "recall": (32, 128),
                "retrieval": (32, 576)}
    for name, (ni, nr) in expected.items():
        check(counts[name]["items"] == ni and counts[name]["rows"] == nr,
              "plan counts %s = %d items / %d rows" % (name, ni, nr))
    docs = manifest["documents"]
    check(len(docs) == 32, "manifest has exactly 32 explore documents")
    by_domain = {}
    for doc in docs:
        check(doc["split"] == "explore", "manifest doc %s split=explore" % doc["id"])
        by_domain.setdefault(doc["domain"], []).append(doc["id"])
    for domain in ("zh", "en", "fiction", "code"):
        check(len(by_domain.get(domain, [])) == 8, "domain %s has 8 docs" % domain)
    check(plan["protocol"] == manifest["protocol"], "plan and manifest protocols agree")
    check(manifest.get("simulated") is True and plan.get("simulated") is True, "plan and manifest marked simulated")
    check(plan["simulated"] is True, "plan marked simulated")
    check(plan.get("mode") == "offline-sim", "plan mode offline-sim")
    if via_cli:
        check(True, "bootstrap CLI succeeded")
    return plan, manifest


def validate_item_rows(rows, subtask, item_id, conditions, natural):
    """Independent lightweight validator for generated rows (not imported from runner)."""
    if not isinstance(rows, list):
        raise AssertionError("%s/%s is not a JSON array" % (subtask, item_id))
    if natural:
        if len(rows) != len(conditions):
            raise AssertionError("%s/%s has %d rows, expected %d" % (subtask, item_id, len(rows), len(conditions)))
        seen = set()
        for row in rows:
            for field in NATURAL_FIELDS:
                if field not in row:
                    raise AssertionError("missing natural field %s in %s/%s" % (field, subtask, item_id))
            if row["doc"] != item_id:
                raise AssertionError("doc mismatch in %s/%s" % (subtask, item_id))
            if row["condition"] not in conditions or row["condition"] in seen:
                raise AssertionError("bad/duplicate condition in %s/%s" % (subtask, item_id))
            seen.add(row["condition"])
            if isinstance(row["n"], bool) or row["n"] != 127:
                raise AssertionError("bad n in %s/%s" % (subtask, item_id))
            for field in ("full_loss", "loss", "delta", "kl"):
                if not isinstance(row[field], (int, float)) or isinstance(row[field], bool) or not math.isfinite(row[field]):
                    raise AssertionError("non-finite %s in %s/%s" % (field, subtask, item_id))
            if abs((row["loss"] - row["full_loss"]) - row["delta"]) > 1e-5:
                raise AssertionError("delta != loss - full_loss in %s/%s" % (subtask, item_id))
        if seen != set(conditions):
            raise AssertionError("condition coverage mismatch in %s/%s" % (subtask, item_id))
    else:
        if len(rows) != 2 * len(conditions):
            raise AssertionError("%s/%s has %d rows, expected %d" % (subtask, item_id, len(rows), 2 * len(conditions)))
        seen = set()
        for row in rows:
            for field in RETRIEVAL_FIELDS:
                if field not in row:
                    raise AssertionError("missing retrieval field %s in %s/%s" % (field, subtask, item_id))
            if row["pair"] != item_id:
                raise AssertionError("pair mismatch in %s/%s" % (subtask, item_id))
            if row["variant"] not in (0, 1) or isinstance(row["variant"], bool):
                raise AssertionError("bad variant in %s/%s" % (subtask, item_id))
            if row["condition"] not in conditions:
                raise AssertionError("bad condition in %s/%s" % (subtask, item_id))
            key = (row["variant"], row["condition"])
            if key in seen:
                raise AssertionError("duplicate variant+condition in %s/%s" % (subtask, item_id))
            seen.add(key)
            m = row["margin"]
            if not isinstance(m, (int, float)) or isinstance(m, bool) or not math.isfinite(m):
                raise AssertionError("non-finite margin in %s/%s" % (subtask, item_id))
            if row["correct"] not in (0, 0.5, 1):
                raise AssertionError("bad correct value %r in %s/%s" % (row["correct"], subtask, item_id))
            if not isinstance(row["clue_visible"], bool):
                raise AssertionError("clue_visible is not bool in %s/%s" % (subtask, item_id))
            expected_correct = 1 if m > 0 else (0.5 if m == 0 else 0)
            if row["correct"] != expected_correct:
                raise AssertionError("correct does not match margin sign in %s/%s" % (subtask, item_id))
        if seen != {(v, c) for v in (0, 1) for c in conditions}:
            raise AssertionError("variant/condition coverage mismatch in %s/%s" % (subtask, item_id))


def validate_subtask(runroot, subtask, item_ids, conditions, natural):
    rows = items_for(runroot, subtask)
    if set(rows) != set(item_ids):
        raise AssertionError("%s item ids mismatch: got %d expected %d" % (subtask, len(rows), len(item_ids)))
    for item_id, payload in rows.items():
        validate_item_rows(payload, subtask, item_id, conditions, natural)
    return rows


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    keep = "--keep" in args
    if any(a != "--keep" for a in args):
        print("usage: python selftest.py [--keep]", file=sys.stderr)
        return 2
    # Do not use tempfile.mkdtemp here: on this Windows/Python 3.15 host its
    # mode-0700 directory loses inherited write access.  Use normal inherited
    # ACLs in the OS temp directory with a cryptographically random name.
    base = Path(tempfile.gettempdir()) / ("dsh-research-sim-selftest-" + secrets.token_hex(6))
    base.mkdir(parents=True, exist_ok=False)
    done = False
    try:
        print("selftest temp root:", base)
        # ---------------------------------------------------------------- bootstrap
        main_dest = base / "main"
        info = B.bootstrap_project(main_dest)
        check(info["documentCount"] == 32 and info["pairCount"] == 32, "bootstrap result: 32 docs, 32 pairs")
        plan, manifest = check_bootstrap_result(main_dest)
        docs = [d["id"] for d in manifest["documents"] if d["split"] == "explore"]
        en_docs = [d["id"] for d in manifest["documents"] if d["split"] == "explore" and d["domain"] == "en"]
        distances = manifest["protocol"]["distances"]
        pair_ids = ["%s-d%d" % (doc, dist) for doc in en_docs for dist in distances]
        check(len(pair_ids) == 32 and len(set(pair_ids)) == 32, "derived 32 unique pair ids from en x distances")
        suites = plan["protocol"]["suites"]

        # Refuse non-offline / extra CLI forms before any result is created.
        res = run_sim(main_dest, ["pilot"], "refuse-no-flag")
        expect(res, 2, "no --offline-sim refused")
        res = run_sim(main_dest, ["pilot", "--offline-sim", "--cuda"], "refuse-extra")
        expect(res, 2, "extra --cuda refused")
        res = run_sim(main_dest, ["pilot", "--offline-sim"], None)
        expect(res, 2, "missing DSH_RESEARCH_ATTEMPT_ID refused")
        res = run_sim(main_dest, ["train", "--offline-sim"], "refuse-action")
        expect(res, 2, "non-enumerated action refused")
        check(not run_root(main_dest).exists(), "refused invocations created no results")

        # ---------------------------------------------------------------- pilot
        res = run_sim(main_dest, ["pilot", "--offline-sim"], "pilot-attempt-001")
        expect(res, 0, "pilot exit 0")
        rr = run_root(main_dest)
        files = sorted(p.relative_to(rr).as_posix() for p in rr.rglob("*") if p.is_file())
        check(files == ["consistency.json", "last-pilot.json", "layers/by_item/zh-01.json", "run.json"],
              "pilot wrote only zh-01 item, run, consistency and last-pilot")
        check(not list(rr.rglob("*.csv")), "pilot wrote no aggregate CSV")
        check(not (rr / "last-stage1.json").exists() and not (rr / "last-stage2.json").exists(),
              "pilot did not write other action markers")
        pilot_rows = items_for(rr, "layers")["zh-01"]
        check(len(pilot_rows) == 30, "pilot zh-01 has 30 rows")
        check([r["condition"] for r in pilot_rows] == suites["layers"], "pilot zh-01 has all 30 layer conditions in order")
        validate_item_rows(pilot_rows, "layers", "zh-01", suites["layers"], True)
        check(True, "pilot zh-01 natural fields, n=127, finite numbers valid")
        pilot_marker = load(rr / "last-pilot.json")
        check(pilot_marker["action"] == "pilot" and pilot_marker["attemptId"] == "pilot-attempt-001",
              "last-pilot action/attemptId")
        check(pilot_marker["status"] == "ok" and pilot_marker["exitCode"] == 0, "last-pilot status/exitCode")
        check(pilot_marker["itemCount"] == 1 and pilot_marker["rowCount"] == 30, "last-pilot counts 1/30")
        check(isinstance(pilot_marker.get("finishedAt"), str) and pilot_marker["finishedAt"].endswith("Z"),
              "last-pilot finishedAt is a UTC ISO timestamp")
        consistency = load(rr / "consistency.json")
        check(consistency.get("ok") is True, "consistency.json ok:true")
        run_meta = load(rr / "run.json")
        for field, want in (("model", plan["model"]), ("revision", plan["revision"]), ("dtype", DTYPE),
                            ("split", SPLIT), ("dataset", plan["data"]), ("seed", plan["protocol"]["seed"]),
                            ("tag", TAG), ("simulated", True)):
            check(run_meta.get(field) == want, "run.json %s matches plan" % field)
        check(run_meta.get("implementation") == plan["implementation"],
              "run.json implementation equals plan implementation")
        check(not any(name.endswith("__pycache__") or name == "__pycache__" for name in os.listdir(rr)),
              "no __pycache__ in results")

        pilot_zh_state = state(rr / "layers" / "by_item" / "zh-01.json")
        pilot_snapshot = snapshot(rr)
        time.sleep(0.05)
        res = run_sim(main_dest, ["pilot", "--offline-sim"], "pilot-attempt-002")
        expect(res, 0, "pilot rerun exit 0")
        after = snapshot(rr, exclude=("last-pilot.json",))
        before = {k: v for k, v in pilot_snapshot.items() if k != "last-pilot.json"}
        check(after == before, "pilot rerun preserved zh-01 mtime/sha and run/consistency")
        check(state(rr / "layers" / "by_item" / "zh-01.json") == pilot_zh_state,
              "pilot zh-01 mtime/hash unchanged on rerun")
        check(load(rr / "last-pilot.json")["attemptId"] == "pilot-attempt-002", "pilot rerun updates only attemptId marker")
        rec = stdout_record(res)
        check(rec["writtenItems"] == 0 and rec["skippedItems"] == 1, "pilot rerun skipped existing item")

        # ---------------------------------------------------------------- stage1
        check(row_count(rr, "layers") == 30, "checkpoint: after pilot rows = 30")
        stage1_pre = snapshot(rr)
        res = run_sim(main_dest, ["stage1", "--offline-sim"], "stage1-attempt-001")
        expect(res, 0, "stage1 exit 0")
        check(row_count(rr, "layers") == 960, "checkpoint: stage1 layers rows = 960")
        check(row_count(rr, "history") == 160 and row_count(rr, "recall") == 128,
              "stage1 history rows=160 recall rows=128")
        stage1_total = sum(row_count(rr, s) for s in ("layers", "history", "recall"))
        check(stage1_total == 1248, "checkpoint: stage1 rows = 1248")
        check(len(items_for(rr, "layers")) == 32 and len(items_for(rr, "history")) == 32 and
              len(items_for(rr, "recall")) == 32, "stage1 has 32 items for each of layers/history/recall")
        validate_subtask(rr, "history", docs, suites["history"], True)
        validate_subtask(rr, "layers", docs, suites["layers"], True)
        validate_subtask(rr, "recall", pair_ids, suites["recall"], False)
        check(True, "stage1 all natural/retrieval rows structurally valid")
        check(state(rr / "layers" / "by_item" / "zh-01.json") == pilot_zh_state,
              "stage1 skipped pilot zh-01 (mtime/hash unchanged)")
        check(state(rr / "run.json") == stage1_pre["run.json"] and state(rr / "consistency.json") == stage1_pre["consistency.json"],
              "stage1 left run.json/consistency.json untouched")
        check(state(rr / "last-pilot.json") == stage1_pre["last-pilot.json"], "stage1 left last-pilot untouched")
        expected_stage1_files = {
            "history/raw.csv", "history/summary.csv", "layers/raw.csv", "layers/summary.csv", "layers/ranking.csv",
            "recall/raw.csv", "recall/summary.csv", "recall/paired.csv",
        }
        for rel in sorted(expected_stage1_files):
            check((rr / rel).is_file() and (rr / rel).stat().st_size > 0, "stage1 artifact exists: " + rel)
        check(not (rr / "select").exists() and not (rr / "retrieval").exists(), "stage1 wrote no stage2 subtask")
        check(not (rr / "last-stage2.json").exists(), "stage1 wrote no last-stage2")
        check(len(csv_rows(rr / "history" / "raw.csv")) == 160, "history raw.csv has 160 rows")
        check(len(csv_rows(rr / "layers" / "raw.csv")) == 960, "layers raw.csv has 960 rows")
        check(len(csv_rows(rr / "recall" / "raw.csv")) == 128, "recall raw.csv has 128 rows")
        check(len(csv_rows(rr / "layers" / "ranking.csv")) == 28, "layers ranking.csv has 28 L layers")
        check(len(csv_rows(rr / "recall" / "paired.csv")) == 64, "recall paired.csv has 32 pairs x 2 conditions")
        check(list(csv_rows(rr / "layers" / "raw.csv")[0]) == list(NATURAL_FIELDS),
              "natural raw.csv uses required column set")
        check(list(csv_rows(rr / "recall" / "raw.csv")[0]) == list(RETRIEVAL_FIELDS),
              "retrieval raw.csv uses required column set")
        all_nat = []
        for sub in ("history", "layers"):
            for payload in items_for(rr, sub).values():
                all_nat.extend(payload)
        negative_deltas = sum(1 for row in all_nat if row["delta"] < 0)
        check(negative_deltas > 0, "natural simulated rows include legal negative deltas: %d" % negative_deltas)
        all_ret = []
        for sub in ("recall",):
            for payload in items_for(rr, sub).values():
                all_ret.extend(payload)
        correct_counts = {str(v): sum(1 for row in all_ret if row["correct"] == v) for v in (0, 0.5, 1)}
        check(set(float(v) for v in correct_counts) and all(int(v) == 0 for v in correct_counts.values()) is False,
              "retrieval correct values are from {0, 0.5, 1}")
        print("correct distribution after recall:", json.dumps(correct_counts))
        m = load(rr / "last-stage1.json")
        check(m["action"] == "stage1" and m["attemptId"] == "stage1-attempt-001" and m["status"] == "ok" and m["exitCode"] == 0,
              "last-stage1 action/attempt/status")
        check(m["itemCount"] == 96 and m["rowCount"] == 1248, "last-stage1 counts 96 / 1248")
        check(not (rr / "last-stage2.json").exists(), "last-stage1 run did not write last-stage2")

        # stage1 rerun: everything except the refreshed marker stays byte/mtime identical.
        stage1_done_snapshot = snapshot(rr)
        time.sleep(0.05)
        res = run_sim(main_dest, ["stage1", "--offline-sim"], "stage1-attempt-002")
        expect(res, 0, "stage1 rerun exit 0")
        after = snapshot(rr, exclude=("last-stage1.json",))
        before = {k: v for k, v in stage1_done_snapshot.items() if k != "last-stage1.json"}
        check(after == before, "stage1 rerun preserved all items/CSVs/other markers mtime+sha")
        check(state(rr / "layers" / "by_item" / "zh-01.json") == pilot_zh_state,
              "stage1 rerun still left zh-01 mtime/hash unchanged")
        check(load(rr / "last-stage1.json")["attemptId"] == "stage1-attempt-002", "stage1 rerun updates attemptId only")
        rec = stdout_record(res)
        check(rec["writtenItems"] == 0 and rec["skippedItems"] == 96, "stage1 rerun skipped all 96 existing items")
        check(load(rr / "last-stage1.json")["rowCount"] == 1248, "stage1 rerun keeps counts")

        # ---------------------------------------------------------------- stage2
        stage1_final_snapshot = snapshot(rr)
        res = run_sim(main_dest, ["stage2", "--offline-sim"], "stage2-attempt-001")
        expect(res, 0, "stage2 exit 0")
        check(row_count(rr, "select") == 288, "stage2 select rows = 288")
        check(row_count(rr, "retrieval") == 576, "stage2 retrieval rows = 576")
        check(len(items_for(rr, "select")) == 32 and len(items_for(rr, "retrieval")) == 32,
              "stage2 has 32 items for select and retrieval")
        validate_subtask(rr, "select", docs, suites["select"], True)
        validate_subtask(rr, "retrieval", pair_ids, suites["retrieval"], False)
        check(True, "stage2 select/retrieval rows structurally valid")
        check(stage1_final_snapshot == {k: v for k, v in snapshot(rr).items() if k in stage1_final_snapshot},
              "stage2 did not modify any earlier result file")
        for rel in ("select/raw.csv", "select/summary.csv", "select/vs_C.csv",
                    "retrieval/raw.csv", "retrieval/summary.csv", "retrieval/paired.csv"):
            check((rr / rel).is_file() and (rr / rel).stat().st_size > 0, "stage2 artifact exists: " + rel)
        check(len(csv_rows(rr / "select" / "raw.csv")) == 288, "select raw.csv has 288 rows")
        check(len(csv_rows(rr / "retrieval" / "raw.csv")) == 576, "retrieval raw.csv has 576 rows")
        check(len(csv_rows(rr / "select" / "summary.csv")) == 9, "select summary.csv has 9 conditions")
        check(len(csv_rows(rr / "retrieval" / "summary.csv")) == 9, "retrieval summary.csv has 9 conditions")
        check(len(csv_rows(rr / "select" / "vs_C.csv")) == 9, "select vs_C.csv covers 9 conditions")
        check(len(csv_rows(rr / "retrieval" / "paired.csv")) == 288, "retrieval paired.csv has 32 pairs x 9 conditions")
        m = load(rr / "last-stage2.json")
        check(m["action"] == "stage2" and m["attemptId"] == "stage2-attempt-001" and m["status"] == "ok" and m["exitCode"] == 0,
              "last-stage2 action/attempt/status")
        check(m["itemCount"] == 64 and m["rowCount"] == 864, "last-stage2 counts 64 / 864")
        all_rows = sum(row_count(rr, s) for s in ALL_SUBTASKS)
        check(all_rows == 2112, "checkpoint: all rows after stage2 = 2112")
        check(load(rr / "last-stage1.json")["attemptId"] == "stage1-attempt-002" and
              load(rr / "last-pilot.json")["attemptId"] == "pilot-attempt-002",
              "stage2 did not rewrite other actions' last markers")
        stray = [p for p in rr.rglob("*") if p.is_file() and (p.name.startswith(".") or ".tmp" in p.name)]
        check(not stray, "no temporary files left in results after normal completion")
        all_ret = []
        for sub in ("recall", "retrieval"):
            for payload in items_for(rr, sub).values():
                all_ret.extend(payload)
        correct_counts = {str(v): sum(1 for row in all_ret if row["correct"] == v) for v in (0, 0.5, 1)}
        check(all(v > 0 for v in correct_counts.values()), "retrieval correct covers 0, 0.5, 1: " + json.dumps(correct_counts))
        ties = sum(1 for row in all_ret if row["margin"] == 0)
        print("retrieval rows:", len(all_ret), "correct distribution:", json.dumps(correct_counts), "ties:", ties)

        # ---------------------------------------------------------------- reproducible second project
        repro = base / "repro"
        p = subprocess.run([sys.executable, "-B", str(HERE / "bootstrap.py"), str(repro)], cwd=str(base),
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        expect(p, 0, "bootstrap CLI exit 0")
        check_bootstrap_result(repro, via_cli=True)
        check((repro / "work" / "plan-Qwen3-0.6B-Base-explore.json").read_bytes() ==
              (main_dest / "work" / "plan-Qwen3-0.6B-Base-explore.json").read_bytes(),
              "bootstrap CLI generates identical plan bytes")
        check((repro / "data" / "v1" / "manifest.json").read_bytes() ==
              (main_dest / "data" / "v1" / "manifest.json").read_bytes(), "bootstrap generates identical manifest bytes")

        started = time.monotonic()
        res = run_sim(repro, ["pilot", "--offline-sim"], "repro-pilot", {"KV_SIM_DELAY_MS": "120"})
        elapsed = time.monotonic() - started
        expect(res, 0, "repro pilot exit 0")
        check(elapsed >= 0.10, "KV_SIM_DELAY_MS=120 caused pre-write sleep (measured %.3fs)" % elapsed)
        expect(run_sim(repro, ["stage1", "--offline-sim"], "repro-stage1"), 0, "repro stage1 exit 0")
        expect(run_sim(repro, ["stage2", "--offline-sim"], "repro-stage2"), 0, "repro stage2 exit 0")
        rr2 = run_root(repro)
        same_items = True
        for sub in ALL_SUBTASKS:
            left = items_for(rr, sub)
            right = items_for(rr2, sub)
            if set(left) != set(right):
                same_items = False
            for item_id in left:
                if left[item_id] != right.get(item_id):
                    same_items = False
        check(same_items, "all by_item numeric JSON bytes are identical across two independent temp projects")
        for sub in ALL_SUBTASKS:
            for name in ("raw.csv", "summary.csv"):
                if (rr / sub / name).read_bytes() != (rr2 / sub / name).read_bytes():
                    raise AssertionError("determinism mismatch: %s/%s" % (sub, name))
        for extra in ("layers/ranking.csv", "recall/paired.csv", "select/vs_C.csv", "retrieval/paired.csv"):
            if (rr / extra).read_bytes() != (rr2 / extra).read_bytes():
                raise AssertionError("determinism mismatch: " + extra)
        check(True, "all raw/summary/extra CSV bytes identical across independent temp projects")
        digest = hashlib.sha256()
        for sub in ALL_SUBTASKS:
            for item_id in sorted(items_for(rr, sub)):
                digest.update(sub.encode())
                digest.update(item_id.encode())
                digest.update((rr / sub / "by_item" / (item_id + ".json")).read_bytes())
        deterministic_digest = digest.hexdigest()

        # ---------------------------------------------------------------- stop at 17, resume only 15
        stop = base / "stopresume"
        B.bootstrap_project(stop)
        expect(run_sim(stop, ["pilot", "--offline-sim"], "stop-pilot"), 0, "stop fixture pilot exit 0")
        srr = run_root(stop)
        spilot_snapshot = snapshot(srr)
        layer_by = srr / "layers" / "by_item"
        t1 = layer_by / "zh-18.json.tmp"
        t2 = layer_by / "zh-19.tmp.json"
        t1.write_text("{}", encoding="utf-8")
        t2.write_text("[]", encoding="utf-8")
        temp_states = {t1.name: state(t1), t2.name: state(t2)}
        # pilot's zh-01 counts as 1; stop when exactly 17 valid layer items exist.
        res = run_sim(stop, ["stage1", "--offline-sim"], "stop-attempt-001", {"KV_SIM_STOP_AFTER": "17"})
        expect(res, 3, "stage1 with KV_SIM_STOP_AFTER=17 exits 3")
        check("KV_SIM_STOP_AFTER" in (res.stdout + res.stderr), "stop exit mentions KV_SIM_STOP_AFTER")
        official = items_for(srr, "layers")
        check(len(official) == 17, "after stop there are exactly 17 valid layers items (pilot zh-01 included)")
        check(set(official) == set(docs[:17]), "stopped layers items are the first 17 derived doc ids")
        check(not (srr / "last-stage1.json").exists(), "stop did not write last-stage1")
        check(all(not list((srr / sub).glob("by_item/*.json")) for sub in ("history", "recall")
                  if (srr / sub).exists()), "stop wrote no history/recall items")
        check(not list(srr.rglob("*.csv")), "stop wrote no unfinished-subtask CSV")
        check(state(srr / "layers" / "by_item" / "zh-01.json") == spilot_snapshot["layers/by_item/zh-01.json"],
              "stop preserved pilot zh-01")
        check(state(srr / "last-pilot.json") == spilot_snapshot["last-pilot.json"], "stop preserved last-pilot")
        stopped_layer_states = {item_id: state(layer_by / (item_id + ".json")) for item_id in official}
        stray = sorted(p.name for p in layer_by.iterdir() if p.is_file() and (p.name.startswith(".") or ".tmp" in p.name))
        check(stray == ["zh-18.json.tmp", "zh-19.tmp.json"], "only injected temp files present after stop (ignored by runner)")
        time.sleep(0.05)
        res = run_sim(stop, ["stage1", "--offline-sim"], "stop-attempt-002")
        expect(res, 0, "stage1 resume exit 0")
        official2 = items_for(srr, "layers")
        new_items = set(official2) - set(official)
        check(len(official2) == 32 and new_items == set(docs[17:]), "resume added exactly the remaining 15 layer items")
        check(all(state(layer_by / (item_id + ".json")) == stopped_layer_states[item_id] for item_id in official),
              "resume kept the existing 17 layer items' mtime/hash unchanged")
        check({t1.name: state(t1), t2.name: state(t2)} == temp_states,
              "temp files ignored and left byte/mtime untouched by resume")
        check(len(items_for(srr, "history")) == 32 and len(items_for(srr, "recall")) == 32,
              "resume completed history 32 and recall 32")
        check(row_count(srr, "layers") == 960 and row_count(srr, "history") == 160 and row_count(srr, "recall") == 128,
              "resumed stage1 totals 960/160/128")
        for rel in ("layers/raw.csv", "layers/summary.csv", "layers/ranking.csv", "history/raw.csv",
                    "history/summary.csv", "recall/raw.csv", "recall/summary.csv", "recall/paired.csv"):
            check((srr / rel).is_file(), "resumed stage1 artifact exists: " + rel)
        m = load(srr / "last-stage1.json")
        check(m["itemCount"] == 96 and m["rowCount"] == 1248 and m["attemptId"] == "stop-attempt-002",
              "resumed last-stage1 has correct counts and current attemptId")

        # ---------------------------------------------------------------- corrupt evidence is preserved
        bad = base / "corrupt"
        B.bootstrap_project(bad)
        expect(run_sim(bad, ["pilot", "--offline-sim"], "corrupt-pilot"), 0, "corruption fixture pilot exit 0")
        brr = run_root(bad)
        zpath = brr / "layers" / "by_item" / "zh-01.json"
        original_zh = zpath.read_bytes()
        zpath.write_bytes(b'[{"doc": "zh-01",')
        corrupt_state = state(zpath)
        res = run_sim(bad, ["stage1", "--offline-sim"], "corrupt-attempt-001")
        check(res.returncode != 0, "corrupt existing zh-01 makes stage1 exit non-zero")
        check(state(zpath) == corrupt_state, "corrupt zh-01 is preserved byte-for-byte")
        check(not (brr / "last-stage1.json").exists(), "corrupt zh-01 did not produce last-stage1")
        check(len(item_paths_for(brr, "layers")) == 1, "corrupt preflight stopped before writing any new layer item")
        print("corrupt-JSON exit code:", res.returncode)

        restored = json.loads(original_zh.decode("utf-8"))
        restored[0]["n"] = 126
        zpath.write_text(json.dumps(restored, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        bad_n_state = state(zpath)
        res = run_sim(bad, ["stage1", "--offline-sim"], "corrupt-attempt-002")
        check(res.returncode != 0, "wrong n (126) existing item makes stage1 exit non-zero")
        check(state(zpath) == bad_n_state, "wrong-n existing zh-01 is preserved")
        check(not (brr / "last-stage1.json").exists(), "wrong-n existing item did not produce last-stage1")
        check(len(item_paths_for(brr, "layers")) == 1, "wrong-n preflight wrote no new layer item")

        nonfinite = json.loads(original_zh.decode("utf-8"))
        nonfinite[0]["kl"] = float("nan")
        zpath.write_text(json.dumps(nonfinite, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        nan_state = state(zpath)
        res = run_sim(bad, ["stage1", "--offline-sim"], "corrupt-attempt-003")
        check(res.returncode != 0, "NaN metric existing item makes stage1 exit non-zero")
        check(state(zpath) == nan_state, "NaN existing zh-01 is preserved")
        check(not (brr / "last-stage1.json").exists(), "NaN metric did not produce last-stage1")
        check(len(item_paths_for(brr, "layers")) == 1, "NaN preflight wrote no new layer item")
        print("wrong-n/NaN exit codes were non-zero (last:", res.returncode, ")")

        # ---------------------------------------------------------------- done
        summary = {
            "ok": True,
            "checks": len(CHECKS),
            "bootstrapDocs": 32,
            "bootstrapPairs": 32,
            "checkpoints": {"afterPilot": 30, "afterStage1Layers": 960, "afterStage1": 1248, "afterStage2": 2112},
            "negativeDeltas": negative_deltas,
            "correctDistribution": correct_counts,
            "ties": ties,
            "stopAfter17": {"layerItemsAfterStop": 17, "addedOnResume": 15, "lastStage1AfterStop": False},
            "deterministicItemDigest": deterministic_digest,
            "selftestRoot": str(base),
            "cleaned": not keep,
        }
        print("SELFTEST OK " + json.dumps(summary, ensure_ascii=False))
        done = True
        return 0
    finally:
        if done and not keep:
            shutil.rmtree(base, ignore_errors=True)
        elif not done:
            print("selftest failed; temp root kept for inspection:", base, file=sys.stderr)


if __name__ == "__main__":
    sys.exit(main())
