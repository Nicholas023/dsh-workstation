#!/usr/bin/env python3
"""Mock Part 3.5 fixed runner for crash-recovery tests (standard library only).

The workstation launches the fixed runner as

    <interpreter> scripts/part35_run.py test --cuda

This mock never touches CUDA, torch or a model. It writes the Part 3.5 result
layout item by item from templates prepared by make_fixture.py, so a test can
interrupt it mid-batch and resume it without rewriting finished items.

Environment knobs (read from the child environment):
  KV_SIM_DELAY_MS      sleep this long before doing any work (liveness window)
  KV_SIM_STOP_AFTER    exit non-zero after this many newly written items
  KV_SIM_NATURAL_ONLY  1 = only the natural subtask (no retrieval / analysis)
  KV_SIM_EXIT_CODE     exit code used by KV_SIM_STOP_AFTER (default 3)
"""
import hashlib
import json
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MOCK = ROOT / "mock"
CONFIG_PATH = MOCK / "config.json"

COMPARISONS = (
    "S35_minus_U",
    "S35_minus_Rmean",
    "S26_minus_S35",
    "S17_minus_S26",
    "S08_minus_S17",
    "D26_minus_S26",
)
TABLES = ("natural.csv", "random.csv", "retrieval.csv")


def sha_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha_file(path):
    return sha_bytes(Path(path).read_bytes())


def write_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + "." + str(os.getpid()) + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2) + "\n", encoding="utf8")
    os.replace(tmp, path)


def write_bytes(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + "." + str(os.getpid()) + ".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def read_json(path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf8"))
    except Exception:
        return default


def main():
    delay = int(os.environ.get("KV_SIM_DELAY_MS", "0") or "0")
    if delay > 0:
        time.sleep(delay / 1000.0)
    config = read_json(CONFIG_PATH)
    if not isinstance(config, dict):
        sys.stderr.write("mock: missing mock/config.json\n")
        return 2

    run_dir = Path(config["runDir"])
    natural_ids = list(config["naturalIds"])
    retrieval_ids = list(config["retrievalIds"])
    identity = dict(config["identity"])
    natural_only = os.environ.get("KV_SIM_NATURAL_ONLY", "") == "1"
    stop_after = int(os.environ.get("KV_SIM_STOP_AFTER", "0") or "0")
    stop_code = int(os.environ.get("KV_SIM_EXIT_CODE", "3") or "3")

    natural_dir = run_dir / "by_item"
    retrieval_dir = run_dir / "retrieval" / "by_item"
    natural_dir.mkdir(parents=True, exist_ok=True)
    retrieval_dir.mkdir(parents=True, exist_ok=True)

    run_path = run_dir / "run.json"
    if not run_path.exists():
        write_json(run_path, identity)
    if not (run_dir / "device.json").exists():
        write_json(run_dir / "device.json", {
            "gpu": config.get("gpu", "MOCK GPU (no CUDA)"),
            "cuda": config.get("cuda", "mock-0"),
        })
    if not (run_dir / "last-test.json").exists():
        write_json(run_dir / "last-test.json", {
            "action": "test",
            "time_utc": "2026-12-17T00:00:00+00:00",
            "peak_allocated": 0,
            "peak_reserved": 0,
        })

    completed_path = run_dir / "completed.json"
    completed = read_json(completed_path, {})
    if not isinstance(completed, dict):
        completed = {}

    items = [("natural", item_id) for item_id in natural_ids]
    if not natural_only:
        items += [("retrieval", item_id) for item_id in retrieval_ids]

    written = 0
    for kind, item_id in items:
        if kind == "natural":
            target = natural_dir / (item_id + ".json")
            template = MOCK / "templates" / "natural" / (item_id + ".json")
            rel = "by_item/" + item_id + ".json"
        else:
            target = retrieval_dir / (item_id + ".json")
            template = MOCK / "templates" / "retrieval" / (item_id + ".json")
            rel = "retrieval/by_item/" + item_id + ".json"
        if target.exists():
            continue
        data = template.read_bytes()
        write_bytes(target, data)
        completed[rel] = sha_bytes(data)
        write_json(completed_path, completed)
        written += 1
        if stop_after > 0 and written >= stop_after:
            sys.stderr.write("mock: interrupted after %d new items\n" % written)
            return stop_code

    if natural_only:
        return 0

    write_json(run_dir / "consistency.json", {
        "full_vs_cached": {"delta": 0.001, "kl": 0.0005},
        "step_vs_cached": {"delta": -0.001, "kl": 0.0004},
        "identity": {"max_logp_diff": 0.0},
        "crop_vs_mask": {"delta": 0.0005, "kl": 0.0002},
    })
    natural_csv = "doc,domain\n" + "".join(item_id + ",natural\n" for item_id in natural_ids)
    random_csv = "random,mean_loss\n" + "".join("R%02d,0.0\n" % index for index in range(1, 9))
    retrieval_csv = "pair,accuracy\n" + "".join(item_id + ",0.5\n" for item_id in retrieval_ids)
    write_bytes(run_dir / "natural.csv", natural_csv.encode("utf8"))
    write_bytes(run_dir / "random.csv", random_csv.encode("utf8"))
    write_bytes(run_dir / "retrieval.csv", retrieval_csv.encode("utf8"))

    comparisons = {name: {"mean": -0.01, "median": -0.01, "lo95": -0.02, "hi95": -0.001} for name in COMPARISONS}
    table_sha256 = {name: sha_file(run_dir / name) for name in TABLES}
    analysis = {
        "plan_sha256": identity["plan_sha256"],
        "frozen_sha256": identity["frozen_sha256"],
        "run_sha256": sha_file(run_path),
        "complete_sha256": sha_file(completed_path),
        "primary": {
            "claim": "mock: S35 beats Rmean and S26 beats S35",
            "passed": True,
            "verdict": "mock directional support",
        },
        "comparisons": comparisons,
        "table_sha256": table_sha256,
    }
    write_json(run_dir / "analysis.json", analysis)
    return 0


if __name__ == "__main__":
    sys.exit(main())
