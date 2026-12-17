#!/usr/bin/env python3
"""Build a mock Part 3.5 managed project for crash-recovery tests.

Standard library only. Copies the minimal read-only subset of the migrated
assets into a fresh managedDir, swaps scripts/part35_run.py for the mock
runner, rewrites plan.scripts["part35_run.py"] and frozen.plan_sha256 so the
mock fixture is self-consistent for importBatch, and lays out the item
templates the mock runner writes item by item.

Prints one JSON summary object on stdout.
"""
import argparse
import hashlib
import json
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
MOCK_RUNNER = HERE / "part35_run.py"
TEST_DIR = "results/Qwen3-0.6B-Base/bf16/part3.5-v1/test"

COPY_FILES = [
    "Part3.5实验方案-20261217.md",
    "Part3.5实验报告-20261217.md",
    "data/part35b-v1/manifest.json",
    "results/part35c-v1-cpu/plan.json",
    "results/Qwen3-0.6B-Base/bf16/part3.5-v1/calibration/frozen.json",
]
COPY_DIRS = ["scripts"]


def sha_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha_file(path):
    return sha_bytes(Path(path).read_bytes())


def dump_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf8")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--assets", required=True)
    ap.add_argument("--dest", required=True)
    args = ap.parse_args()
    assets = Path(args.assets).resolve()
    dest = Path(args.dest).resolve()
    dest.mkdir(parents=True, exist_ok=True)

    for rel in COPY_FILES:
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(assets / rel, target)
    for rel in COPY_DIRS:
        target = dest / rel
        if target.exists():
            shutil.rmtree(target)
        shutil.copytree(assets / rel, target)
    shutil.copyfile(MOCK_RUNNER, dest / "scripts" / "part35_run.py")

    plan_path = dest / "results/part35c-v1-cpu/plan.json"
    frozen_path = dest / "results/Qwen3-0.6B-Base/bf16/part3.5-v1/calibration/frozen.json"
    manifest_path = dest / "data/part35b-v1/manifest.json"
    scheme_path = dest / "Part3.5实验方案-20261217.md"
    report_path = dest / "Part3.5实验报告-20261217.md"

    plan = json.loads(plan_path.read_text(encoding="utf8"))
    plan["scripts"]["part35_run.py"] = sha_file(MOCK_RUNNER)
    dump_json(plan_path, plan)

    frozen = json.loads(frozen_path.read_text(encoding="utf8"))
    frozen["plan_sha256"] = sha_file(plan_path)
    dump_json(frozen_path, frozen)

    manifest = json.loads(manifest_path.read_text(encoding="utf8"))
    test_docs = [d for d in manifest["documents"] if d.get("split") == "test"]
    natural_ids = [d["id"] for d in test_docs]
    distances = list(manifest["distances"])
    english = [d["id"] for d in test_docs if d.get("domain") == "en"]
    retrieval_ids = [doc_id + "-d" + str(distance) for doc_id in english for distance in distances]

    run_dir = dest / TEST_DIR
    if run_dir.exists():
        shutil.rmtree(run_dir)
    run_dir.mkdir(parents=True, exist_ok=True)

    templates = dest / "mock" / "templates"
    if templates.exists():
        shutil.rmtree(templates)
    for kind, sub, ids in (
        ("natural", "by_item", natural_ids),
        ("retrieval", "retrieval/by_item", retrieval_ids),
    ):
        out_dir = templates / kind
        out_dir.mkdir(parents=True, exist_ok=True)
        for item_id in ids:
            src = assets / TEST_DIR / sub / (item_id + ".json")
            shutil.copyfile(src, out_dir / (item_id + ".json"))

    source_run = json.loads((assets / TEST_DIR / "run.json").read_text(encoding="utf8"))
    identity = {
        "action": "test",
        "plan_sha256": sha_file(plan_path),
        "frozen_sha256": sha_file(frozen_path),
        "model": source_run["model"],
        "revision": source_run["revision"],
        "weights_sha256": source_run["weights_sha256"],
        "data": sha_file(manifest_path),
        "dtype": source_run["dtype"],
        "attention": source_run["attention"],
        "seed": source_run["seed"],
    }
    config = {
        "version": 1,
        "runDir": str(run_dir),
        "naturalIds": natural_ids,
        "retrievalIds": retrieval_ids,
        "identity": identity,
        "gpu": "MOCK GPU (no CUDA)",
        "cuda": "mock-0",
    }
    dump_json(dest / "mock" / "config.json", config)

    summary = {
        "managedDir": str(dest),
        "planPath": str(plan_path),
        "frozenPath": str(frozen_path),
        "manifestPath": str(manifest_path),
        "runDir": str(run_dir),
        "reportPath": str(report_path),
        "schemePath": str(scheme_path),
        "schemeSha256": sha_file(scheme_path),
        "planSha256": sha_file(plan_path),
        "frozenSha256": sha_file(frozen_path),
        "dataSha256": sha_file(manifest_path),
        "model": identity["model"],
        "revision": identity["revision"],
        "weightsSha256": identity["weights_sha256"],
        "dtype": identity["dtype"],
        "attention": identity["attention"],
        "seed": identity["seed"],
        "naturalIds": natural_ids,
        "retrievalIds": retrieval_ids,
    }
    sys.stdout.write(json.dumps(summary, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
