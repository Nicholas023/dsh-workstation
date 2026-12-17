#!/usr/bin/env python3
"""Create an offline simulated KV Cache research project root.

Python API:
    from bootstrap import bootstrap_project, bootstrap
    info = bootstrap_project(dest)          # dest = new or empty directory

CLI:
    python <repo>/workstation/research-sim/bootstrap.py <DEST>

Only the Python standard library is used.  The generated DEST contains the
fixed plan, a synthetic manifest whose SHA-256 is written into the plan, copies
of the simulator scripts (hashed into plan.implementation), and RUN.md.  It
does not create a virtualenv, copy corpus text, call a model or probe a GPU.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import sys
from pathlib import Path
from typing import Any

# Templates live beside this file, independent of the caller's cwd.
SIM_ROOT = Path(__file__).resolve().parent
TEMPLATE_SCRIPTS = ("protocol.py", "run_experiment.py")
PLAN_RELATIVE = "work/plan-Qwen3-0.6B-Base-explore.json"
MANIFEST_RELATIVE = "data/v1/manifest.json"

MODEL = "Qwen3-0.6B-Base"
SPLIT = "explore"
SEED = 20261216
DISTANCES = [64, 384, 1024, 2560]
DOMAINS = ["zh", "en", "fiction", "code"]
DOCS_PER_DOMAIN = 8
# Synthetic, deterministic identifier (not a real upstream commit).
REVISION = hashlib.sha256(b"dsh-workstation research-sim synthetic revision v1").hexdigest()[:40]

SUITES = {
    "history": ["A", "R128", "R512", "R1024", "R2048"],
    "layers": ["A", "B"] + ["L%02d" % index for index in range(1, 29)],
    "select": ["A", "B", "C", "D17", "D41", "D89", "E", "F", "G"],
    "recall": ["A", "B"],
    "retrieval": ["A", "B", "C", "D17", "D41", "D89", "E", "F", "G"],
}
ROWS_PER_ITEM = {"history": 5, "layers": 30, "select": 9, "recall": 4, "retrieval": 18}
ITEMS_PER_SUBTASK = {"history": 32, "layers": 32, "select": 32, "recall": 32, "retrieval": 32}
COUNTS = {name: {"items": ITEMS_PER_SUBTASK[name], "rows": ITEMS_PER_SUBTASK[name] * ROWS_PER_ITEM[name]}
          for name in ("history", "layers", "select", "recall", "retrieval")}

PROTOCOL = {
    "history": 3072,
    "continuation": 128,
    "keep": 512,
    "layers": 28,
    "prefix": 32,
    "tail": 224,
    "block": 64,
    "top_k": 4,
    "observation": 32,
    "distances": list(DISTANCES),
    "seed": SEED,
    "suites": {name: list(values) for name, values in SUITES.items()},
    "domains": list(DOMAINS),
}

# Counts above are derived from this fixture's suites; a change to a suite must
# also change the row count, and the runner rejects an inconsistent plan.
for _name, _suite in SUITES.items():
    _variants = 2 if _name in ("recall", "retrieval") else 1
    assert ROWS_PER_ITEM[_name] == len(_suite) * _variants, _name
    assert COUNTS[_name]["rows"] == ITEMS_PER_SUBTASK[_name] * ROWS_PER_ITEM[_name], _name
assert len(SUITES["layers"]) == 30
assert len(SUITES["history"]) == 5
assert len(SUITES["select"]) == 9
assert len(SUITES["recall"]) == 2
assert len(SUITES["retrieval"]) == 9


def _json_bytes(value: Any) -> bytes:
    return (json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8")


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def build_manifest() -> dict:
    """Return the synthetic manifest (only id/domain/split metadata per doc)."""
    documents = []
    for domain in DOMAINS:
        for index in range(1, DOCS_PER_DOMAIN + 1):
            documents.append({
                "id": "%s-%02d" % (domain, index),
                "domain": domain,
                "split": SPLIT,
            })
    return {
        "schemaVersion": 1,
        "simulated": True,
        "note": "Synthetic metadata only. No corpus text, weights, or model output is present.",
        "model": MODEL,
        "seed": SEED,
        "protocol": PROTOCOL,
        "documents": documents,
    }


def _template_files() -> dict:
    paths = {name: SIM_ROOT / "scripts" / name for name in TEMPLATE_SCRIPTS}
    paths["RUN.md"] = SIM_ROOT / "RUN.md"
    missing = [str(path) for path in paths.values() if not path.is_file()]
    if missing:
        raise FileNotFoundError("research-sim template(s) missing: " + ", ".join(missing))
    return paths


def _prepare_dest(dest) -> Path:
    path = Path(os.fspath(dest)).expanduser()
    if path.exists():
        if not path.is_dir():
            raise FileExistsError("DEST exists and is not a directory: %s" % path)
        if any(path.iterdir()):
            raise FileExistsError("DEST must be absent or empty: %s" % path)
    else:
        path.mkdir(parents=True, exist_ok=False)
    return path


def bootstrap_project(dest) -> dict:
    """Generate a simulated research project at DEST; return its summary dict.

    dest may be a str or os.PathLike.  An existing non-empty directory is
    refused rather than overwritten.
    """
    templates = _template_files()
    root = _prepare_dest(dest)
    scripts_dir = root / "scripts"
    data_dir = root / "data" / "v1"
    work_dir = root / "work"
    scripts_dir.mkdir(parents=True, exist_ok=True)
    data_dir.mkdir(parents=True, exist_ok=True)
    work_dir.mkdir(parents=True, exist_ok=True)

    implementation = {}
    for name in TEMPLATE_SCRIPTS:
        data = templates[name].read_bytes()
        destination = scripts_dir / name
        destination.write_bytes(data)
        implementation[name] = _sha256(destination.read_bytes())

    run_bytes = templates["RUN.md"].read_bytes()
    (root / "RUN.md").write_bytes(run_bytes)

    manifest = build_manifest()
    manifest_bytes = _json_bytes(manifest)
    manifest_path = data_dir / "manifest.json"
    manifest_path.write_bytes(manifest_bytes)
    manifest_sha = _sha256(manifest_path.read_bytes())

    plan = {
        "schemaVersion": 1,
        "mode": "offline-sim",
        "simulated": True,
        "model": MODEL,
        "revision": REVISION,
        "split": SPLIT,
        "data": manifest_sha,
        "implementation": implementation,
        "protocol": PROTOCOL,
        "counts": COUNTS,
        "note": "Synthetic offline-simulation fixture. No GPU, model, network or corpus was used.",
    }
    plan_path = work_dir / "plan-Qwen3-0.6B-Base-explore.json"
    plan_path.write_bytes(_json_bytes(plan))

    # Recompute all three plan claims from disk and fail loudly if they drifted.
    if _sha256(manifest_path.read_bytes()) != plan["data"]:
        raise RuntimeError("bootstrap internal error: manifest hash drifted")
    for name, digest in implementation.items():
        if _sha256((scripts_dir / name).read_bytes()) != digest:
            raise RuntimeError("bootstrap internal error: script hash drifted: %s" % name)

    return {
        "root": str(root.resolve()),
        "planPath": str(plan_path.resolve()),
        "manifestPath": str(manifest_path.resolve()),
        "manifestSha256": manifest_sha,
        "planSha256": _sha256(plan_path.read_bytes()),
        "implementation": dict(implementation),
        "documentCount": len(manifest["documents"]),
        "pairCount": len([doc for doc in manifest["documents"] if doc["domain"] == "en"]) * len(DISTANCES),
    }


# Both names are intentionally public: callers may use either spelling.
bootstrap = bootstrap_project


def main(argv=None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) != 1:
        print("usage: python bootstrap.py <DEST>", file=sys.stderr)
        return 2
    try:
        info = bootstrap_project(args[0])
    except FileExistsError as exc:
        print("refused: %s" % exc, file=sys.stderr)
        return 2
    except Exception as exc:
        print("bootstrap failed: %s: %s" % (type(exc).__name__, exc), file=sys.stderr)
        return 1
    print(json.dumps(info, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
