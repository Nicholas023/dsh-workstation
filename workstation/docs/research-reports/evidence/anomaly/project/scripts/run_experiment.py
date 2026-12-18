#!/usr/bin/env python3
"""Offline simulated KV Cache experiment runner (standard library only).

Usage (cwd MUST be the project root):
    python <root>/scripts/run_experiment.py <pilot|stage1|stage2> --offline-sim

The project root is obtained ONLY from Path.cwd().  This program never runs
another command, opens a socket, imports a model runtime, or touches a GPU.
All measurements are synthetic.  Required environment: DSH_RESEARCH_ATTEMPT_ID.
"""
from __future__ import annotations

import csv
import io
import json
import math
import os
import statistics
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

# Keep a copied project root free of __pycache__ side effects.  Importing the
# sibling protocol module needs only the script directory, never the project root.
sys.dont_write_bytecode = True
_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))
import protocol as P  # noqa: E402

EXIT_OK = 0
EXIT_INTERNAL = 1
EXIT_USAGE = 2
EXIT_STOPPED = 3
EXIT_INTEGRITY = 4

USAGE = "usage: python <root>/scripts/run_experiment.py <pilot|stage1|stage2> --offline-sim"


class UsageError(Exception):
    """Bad CLI or environment contract; nothing is written."""


class IntegrityError(Exception):
    """Existing evidence conflicts with the plan; preserve it and stop."""


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_cli(argv: list) -> str:
    action = None
    offline = 0
    for arg in argv:
        if arg == "--offline-sim":
            offline += 1
        elif arg in P.ACTIONS:
            if action is not None:
                raise UsageError("exactly one action is allowed")
            action = arg
        else:
            raise UsageError("unsupported argument: %r" % (arg,))
    if offline == 0:
        raise UsageError("missing --offline-sim; this simulator refuses to run without it")
    if offline > 1:
        raise UsageError("--offline-sim was given more than once")
    if action is None:
        raise UsageError("missing action")
    return action


def read_attempt_id() -> str:
    raw = os.environ.get("DSH_RESEARCH_ATTEMPT_ID")
    if raw is None or not raw.strip():
        raise UsageError("DSH_RESEARCH_ATTEMPT_ID must be set to a non-empty value")
    value = raw
    if len(value) > 200 or any(ord(ch) < 32 for ch in value):
        raise UsageError("DSH_RESEARCH_ATTEMPT_ID is not a valid attempt identifier")
    return value


def read_stop_after():
    raw = os.environ.get("KV_SIM_STOP_AFTER")
    if raw is None or raw.strip() == "":
        return None
    try:
        value = int(raw.strip())
    except ValueError as exc:
        raise UsageError("KV_SIM_STOP_AFTER must be a positive integer") from exc
    if value < 1:
        raise UsageError("KV_SIM_STOP_AFTER must be a positive integer")
    return value


def read_delay_ms() -> int:
    raw = os.environ.get("KV_SIM_DELAY_MS")
    if raw is None or raw.strip() == "":
        return 0
    try:
        value = int(raw.strip())
    except ValueError as exc:
        raise UsageError("KV_SIM_DELAY_MS must be a non-negative integer") from exc
    if value < 0:
        raise UsageError("KV_SIM_DELAY_MS must be a non-negative integer")
    return value


def atomic_write_bytes(path: Path, data: bytes) -> None:
    """Write a sibling .tmp file, fsync it and atomically os.replace it."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix="." + path.name + ".", suffix=".tmp", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    except BaseException:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        raise


def atomic_write_json(path: Path, value) -> None:
    atomic_write_bytes(path, P.canonical_json_bytes(value))


def _is_scratch_name(name: str) -> bool:
    """Same scratch classification as the host scanner: hidden/tmp/part/bak."""
    if name.startswith("."):
        return True
    lower = name.lower()
    if lower.endswith("tmp"):
        return True
    return any(part in ("tmp", "part", "partial", "bak") for part in lower.split("."))


def _official_items(by_item_dir: Path) -> dict:
    """Map item id -> path for formal JSON files only (scratch files ignored)."""
    if not by_item_dir.is_dir():
        return {}
    found = {}
    for entry in by_item_dir.iterdir():
        if not entry.is_file() or _is_scratch_name(entry.name):
            continue
        name = entry.name
        if not name.endswith(".json"):
            continue
        found[name[:-5]] = entry
    return found


def _has_formal_files(results_dir: Path) -> bool:
    if not results_dir.exists():
        return False
    for _dirpath, _dirnames, filenames in os.walk(results_dir):
        for name in filenames:
            if _is_scratch_name(name):
                continue
            return True
    return False


def _ensure_under(root: Path, path: Path, label: str) -> None:
    try:
        resolved = path.resolve()
    except OSError:
        return
    try:
        resolved.relative_to(root)
    except ValueError:
        raise IntegrityError("%s escapes the project root: %s" % (label, path))


def preflight_items(spec: dict, results_dir: Path, action: str) -> dict:
    """Validate all present official items for this action's subtasks.

    Returns {subtask: {item_id: rows}}.  A corrupt/unknown item is never
    rewritten or deleted: the caller exits non-zero and leaves it in place.
    """
    existing = {}
    for subtask in P.SUBTASKS_BY_ACTION[action]:
        info = spec["subtasks"][subtask]
        by_dir = results_dir / subtask / "by_item"
        files = _official_items(by_dir)
        allowed = set(info["itemIds"])
        unknown = sorted(set(files) - allowed)
        if unknown:
            raise IntegrityError("unexpected formal item file(s) in %s/by_item: %s" %
                                 (subtask, ", ".join(unknown[:3])))
        valid = {}
        for item_id in info["itemIds"]:
            path = files.get(item_id)
            if path is None:
                continue
            try:
                rows = P.load_json_strict(path)
            except P.ProtocolError as exc:
                raise IntegrityError("existing formal item is unreadable, left untouched: %s (%s)" %
                                     (path, exc)) from exc
            errors = P.validate_item_rows(spec, subtask, item_id, rows)
            if errors:
                raise IntegrityError("existing formal item is invalid, left untouched: %s (%s)" %
                                     (path, "; ".join(errors[:4])))
            valid[item_id] = rows
        existing[subtask] = valid
    return existing


def _expect(condition: bool, message: str) -> None:
    if not condition:
        raise IntegrityError(message)


def check_existing_run(path: Path, spec: dict, actual_implementation: dict):
    """Return parsed run.json, or None when absent. Mismatch raises."""
    if not path.exists():
        return None
    try:
        raw = P.load_json_strict(path)
    except P.ProtocolError as exc:
        raise IntegrityError("run.json is unreadable, left untouched: %s" % exc) from exc
    if not isinstance(raw, dict):
        raise IntegrityError("run.json is not a JSON object; left untouched")
    expected = {
        "model": spec["model"],
        "revision": spec["revision"],
        "dtype": spec["dtype"],
        "split": spec["split"],
        "dataset": spec["dataset"],
        "seed": spec["seed"],
    }
    for key, want in expected.items():
        if raw.get(key) != want:
            raise IntegrityError("run.json %s does not match the plan; refusing to write" % key)
    if raw.get("tag") is not None and raw.get("tag") != spec["tag"]:
        raise IntegrityError("run.json tag does not match the plan; refusing to write")
    if raw.get("simulated") is not True:
        raise IntegrityError("run.json is missing simulated=true; refusing to write")
    if not isinstance(raw.get("implementation"), dict) or raw.get("implementation") != actual_implementation:
        raise IntegrityError("run.json implementation fingerprint does not match the scripts; refusing to write")
    return raw


def check_existing_consistency(path: Path):
    if not path.exists():
        return None
    try:
        raw = P.load_json_strict(path)
    except P.ProtocolError as exc:
        raise IntegrityError("consistency.json is unreadable, left untouched: %s" % exc) from exc
    if not isinstance(raw, dict) or raw.get("ok") is not True:
        raise IntegrityError("consistency.json is not ok; left untouched")
    return raw


def make_run_record(spec: dict, actual_implementation: dict) -> dict:
    # Top-level identity matches the research program's run.json convention.
    return {
        "schemaVersion": P.SCHEMA_VERSION,
        "mode": "offline-sim",
        "simulated": True,
        "model": spec["model"],
        "revision": spec["revision"],
        "dtype": spec["dtype"],
        "tag": spec["tag"],
        "split": spec["split"],
        "dataset": spec["dataset"],
        "seed": spec["seed"],
        "implementation": actual_implementation,
        "protocol": spec["protocol"],
        "outputRoot": "results/%s/%s/%s/%s" % (spec["model"], spec["dtype"], spec["tag"], spec["split"]),
        "note": "Synthetic offline simulation only; no model, corpus, CUDA or network was used.",
    }


def make_consistency_record() -> dict:
    return {
        "ok": True,
        "simulated": True,
        "schemaVersion": P.SCHEMA_VERSION,
        "checkedAt": utc_now(),
        "checks": {
            "planDataMatchesManifest": True,
            "implementationHashesMatch": True,
            "runIdentityMatches": True,
            "itemSchemasValid": True,
        },
    }


def action_item_ids(spec: dict, action: str) -> dict:
    if action == "pilot":
        return {"layers": [spec["pilotItem"]]}
    return {name: list(spec["subtasks"][name]["itemIds"]) for name in P.SUBTASKS_BY_ACTION[action]}


def _fmt(value) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float):
        return repr(value)
    return str(value)


def _csv_bytes(header: list, rows: list) -> bytes:
    buffer = io.StringIO(newline="")
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(header)
    for row in rows:
        writer.writerow(row)
    return buffer.getvalue().encode("utf-8")


def _aggregate(values: list) -> dict:
    """Mean, population SD, min and max for a non-empty numeric list."""
    if not values:
        return {"mean": 0.0, "sd": 0.0, "min": 0.0, "max": 0.0}
    mean = sum(values) / float(len(values))
    sd = statistics.pstdev(values) if len(values) > 1 else 0.0
    return {"mean": mean, "sd": sd, "min": min(values), "max": max(values)}


def _round(value: float, digits: int = 10) -> float:
    value = round(float(value), digits)
    if value == 0.0:
        return 0.0
    return value


def canonical_rows_for_subtask(spec: dict, subtask: str, by_item: dict) -> list:
    """Flatten validated item rows in canonical item/variant/condition order."""
    info = spec["subtasks"][subtask]
    out = []
    conditions = info["conditions"]
    if info["kind"] == "natural":
        for item_id in info["itemIds"]:
            rows = by_item[item_id]
            index = {row["condition"]: row for row in rows}
            for condition in conditions:
                row = index[condition]
                out.append({
                    "doc": item_id,
                    "condition": condition,
                    "n": row["n"],
                    "full_loss": row["full_loss"],
                    "loss": row["loss"],
                    "delta": row["delta"],
                    "kl": row["kl"],
                })
    else:
        for item_id in info["itemIds"]:
            rows = by_item[item_id]
            index = {(int(row["variant"]), row["condition"]): row for row in rows}
            for variant in (0, 1):
                for condition in conditions:
                    row = index[(variant, condition)]
                    out.append({
                        "pair": item_id,
                        "variant": variant,
                        "condition": condition,
                        "margin": row["margin"],
                        "correct": row["correct"],
                        "clue_visible": row["clue_visible"],
                    })
    return out


def build_raw_csv(spec: dict, subtask: str, by_item: dict) -> bytes:
    rows = canonical_rows_for_subtask(spec, subtask, by_item)
    info = spec["subtasks"][subtask]
    if info["kind"] == "natural":
        header = list(P.NATURAL_FIELDS)
    else:
        header = list(P.RETRIEVAL_FIELDS)
    return _csv_bytes(header, [[_fmt(row[field]) for field in header] for row in rows])


def _natural_summary_rows(spec: dict, subtask: str, flat_rows: list) -> list:
    info = spec["subtasks"][subtask]
    rows = []
    for condition in info["conditions"]:
        subset = [row for row in flat_rows if row["condition"] == condition]
        items = sorted({row["doc"] for row in subset})
        stats = {field: _aggregate([float(row[field]) for row in subset])
                 for field in ("full_loss", "loss", "delta", "kl")}
        rows.append([
            condition, len(items), len(subset),
            _fmt(_round(stats["full_loss"]["mean"])), _fmt(_round(stats["loss"]["mean"])),
            _fmt(_round(stats["delta"]["mean"])), _fmt(_round(stats["delta"]["sd"])),
            _fmt(_round(stats["delta"]["min"])), _fmt(_round(stats["delta"]["max"])),
            _fmt(_round(stats["kl"]["mean"])),
            sum(1 for row in subset if float(row["delta"]) < 0),
        ])
    return rows


NATURAL_SUMMARY_HEADER = ["condition", "items", "rows", "full_loss_mean", "loss_mean",
                          "delta_mean", "delta_sd", "delta_min", "delta_max", "kl_mean",
                          "negative_delta_rows"]


def build_summary_csv(spec: dict, subtask: str, flat_rows: list) -> bytes:
    info = spec["subtasks"][subtask]
    if info["kind"] == "natural":
        header = list(NATURAL_SUMMARY_HEADER)
        return _csv_bytes(header, _natural_summary_rows(spec, subtask, flat_rows))

    by_condition = {}
    for condition in info["conditions"]:
        subset = [row for row in flat_rows if row["condition"] == condition]
        correct = [float(row["correct"]) for row in subset]
        margin = [float(row["margin"]) for row in subset]
        visible = [1.0 if row["clue_visible"] else 0.0 for row in subset]
        pair_acc = []
        for pair_id in info["itemIds"]:
            pair_rows = [row for row in subset if row["pair"] == pair_id]
            pair_acc.append(sum(float(row["correct"]) for row in pair_rows) / 2.0)
        by_condition[condition] = {
            "items": len(info["itemIds"]), "rows": len(subset),
            "accuracy": sum(correct) / len(correct) if correct else 0.0,
            "both": sum(1 for value in pair_acc if value == 1.0) / len(pair_acc) if pair_acc else 0.0,
            "margin": sum(margin) / len(margin) if margin else 0.0,
            "visible": sum(visible) / len(visible) if visible else 0.0,
        }
    baseline = by_condition.get("A", {}).get("accuracy", 0.0)
    header = ["condition", "items", "rows", "accuracy", "both_correct_rate",
              "margin_mean", "clue_visible_rate", "drop_pp_vs_A"]
    out = []
    for condition in info["conditions"]:
        agg = by_condition[condition]
        out.append([condition, agg["items"], agg["rows"], _fmt(_round(agg["accuracy"])),
                    _fmt(_round(agg["both"])), _fmt(_round(agg["margin"])),
                    _fmt(_round(agg["visible"])), _fmt(_round((baseline - agg["accuracy"]) * 100.0))])
    return _csv_bytes(header, out)


def build_layers_ranking(spec: dict, flat_rows: list) -> bytes:
    info = spec["subtasks"]["layers"]
    conditions = [c for c in info["conditions"] if c not in ("A", "B")]
    stats = []
    for condition in conditions:
        subset = [row for row in flat_rows if row["condition"] == condition]
        delta = [float(row["delta"]) for row in subset]
        agg = _aggregate(delta)
        stats.append((condition, len(subset), agg, sum(1 for v in delta if v < 0),
                      sum(float(row["kl"]) for row in subset) / len(subset) if subset else 0.0))
    stats.sort(key=lambda item: (-item[2]["mean"], item[0]))
    header = ["rank", "condition", "items", "mean_delta", "sd_delta", "min_delta",
              "max_delta", "mean_kl", "negative_delta_rows"]
    out = []
    for rank, (condition, rows, agg, neg, mean_kl) in enumerate(stats, start=1):
        out.append([rank, condition, rows, _fmt(_round(agg["mean"])), _fmt(_round(agg["sd"])),
                    _fmt(_round(agg["min"])), _fmt(_round(agg["max"])),
                    _fmt(_round(mean_kl)), neg])
    return _csv_bytes(header, out)


def build_select_vs_c(spec: dict, by_item: dict) -> bytes:
    info = spec["subtasks"]["select"]
    conditions = info["conditions"]
    if "C" not in conditions:
        raise IntegrityError("select has no C baseline condition")
    fields = ("full_loss", "loss", "delta", "kl")
    table = {cond: {} for cond in conditions}
    for item_id in info["itemIds"]:
        index = {row["condition"]: row for row in by_item[item_id]}
        for cond in conditions:
            table[cond][item_id] = index[cond]
    header = ["condition", "baseline", "items", "mean_loss_minus_C", "sd_loss_minus_C",
              "min_loss_minus_C", "max_loss_minus_C", "mean_delta_minus_C", "sd_delta_minus_C",
              "min_delta_minus_C", "max_delta_minus_C", "mean_kl_minus_C", "wins", "losses", "ties"]
    out = []
    for condition in conditions:
        diffs = {field: [] for field in ("loss", "delta", "kl")}
        for item_id in info["itemIds"]:
            cond_row = table[condition][item_id]
            base_row = table["C"][item_id]
            for field in ("loss", "delta", "kl"):
                diffs[field].append(float(cond_row[field]) - float(base_row[field]))
        loss_stats = _aggregate(diffs["loss"])
        delta_stats = _aggregate(diffs["delta"])
        kl_stats = _aggregate(diffs["kl"])
        out.append([
            condition, "C", len(info["itemIds"]),
            _fmt(_round(loss_stats["mean"])), _fmt(_round(loss_stats["sd"])),
            _fmt(_round(loss_stats["min"])), _fmt(_round(loss_stats["max"])),
            _fmt(_round(delta_stats["mean"])), _fmt(_round(delta_stats["sd"])),
            _fmt(_round(delta_stats["min"])), _fmt(_round(delta_stats["max"])),
            _fmt(_round(kl_stats["mean"])),
            sum(1 for value in diffs["loss"] if value < 0),
            sum(1 for value in diffs["loss"] if value > 0),
            sum(1 for value in diffs["loss"] if value == 0),
        ])
    return _csv_bytes(header, out)


def build_paired_csv(spec: dict, subtask: str, flat_rows: list) -> bytes:
    info = spec["subtasks"][subtask]
    conditions = info["conditions"]
    header = ["pair", "doc", "distance", "condition", "accuracy", "drop_pp",
              "both_correct", "margin", "visible"]
    grouped = {}
    for row in flat_rows:
        grouped.setdefault((row["pair"], row["condition"]), []).append(row)
    out = []
    for pair_id in info["itemIds"]:
        meta = info["pairs"][pair_id]
        baseline_rows = grouped[(pair_id, "A")]
        baseline_acc = sum(float(row["correct"]) for row in baseline_rows) / float(len(baseline_rows))
        for condition in conditions:
            rows = grouped[(pair_id, condition)]
            correct = [float(row["correct"]) for row in rows]
            margins = [float(row["margin"]) for row in rows]
            visible = [1.0 if row["clue_visible"] else 0.0 for row in rows]
            accuracy = sum(correct) / float(len(correct))
            both = 1 if all(value == 1.0 for value in correct) else 0
            out.append([pair_id, meta["doc"], meta["distance"], condition,
                        _fmt(_round(accuracy)), _fmt(_round((baseline_acc - accuracy) * 100.0)),
                        both, _fmt(_round(sum(margins) / float(len(margins)))),
                        _fmt(_round(sum(visible) / float(len(visible))))])
    return _csv_bytes(header, out)


def aggregate_outputs(spec: dict, subtask: str, by_item: dict) -> dict:
    """Return {relative_csv_name: bytes} for one complete stage1/stage2 subtask."""
    flat = canonical_rows_for_subtask(spec, subtask, by_item)
    out = {
        "raw.csv": build_raw_csv(spec, subtask, by_item),
        "summary.csv": build_summary_csv(spec, subtask, flat),
    }
    if subtask == "layers":
        out["ranking.csv"] = build_layers_ranking(spec, flat)
    elif subtask in ("recall", "retrieval"):
        out["paired.csv"] = build_paired_csv(spec, subtask, flat)
    elif subtask == "select":
        out["vs_C.csv"] = build_select_vs_c(spec, by_item)
    return out


def write_aggregate_files(spec: dict, results_dir: Path, subtask: str, by_item: dict) -> dict:
    """Write complete-subtask CSVs without overwriting conflicting evidence."""
    artifacts = aggregate_outputs(spec, subtask, by_item)
    targets = {results_dir / subtask / name: data for name, data in artifacts.items()}
    for path, data in targets.items():
        if path.exists():
            try:
                current = path.read_bytes()
            except OSError as exc:
                raise IntegrityError("cannot read existing artifact: %s" % path) from exc
            if current != data:
                raise IntegrityError("existing artifact differs from deterministic aggregate; left untouched: %s" % path)
    for path, data in targets.items():
        if path.exists():
            continue
        atomic_write_bytes(path, data)
    return {str(path.relative_to(results_dir)): len(data) for path, data in targets.items()}


def run(argv: list) -> int:
    # Required CLI/environment contract is checked before touching the filesystem.
    action = parse_cli(argv)
    attempt_id = read_attempt_id()
    stop_after = read_stop_after()
    delay_ms = read_delay_ms()

    # The project root is ONLY the process working directory. No path CLI/env.
    root = Path.cwd()
    try:
        root = root.resolve()
    except OSError:
        pass

    plan, manifest, manifest_sha = P.load_plan_and_manifest(root)
    actual_impl = P.verify_implementation(root, plan.get("implementation"))
    spec = P.derive_spec(plan, manifest, manifest_sha)

    results_dir = root / "results" / spec["model"] / spec["dtype"] / spec["tag"] / spec["split"]
    _ensure_under(root, results_dir, "results directory")

    # Validate existing official items and metadata BEFORE creating anything.
    existing = preflight_items(spec, results_dir, action)
    run_path = results_dir / "run.json"
    consistency_path = results_dir / "consistency.json"
    run_record = check_existing_run(run_path, spec, actual_impl)
    check_existing_consistency(consistency_path)

    if run_record is None and _has_formal_files(results_dir):
        raise IntegrityError("run.json is missing while formal result files exist; refusing to manufacture identity")

    layer_existing_count = len(existing.get("layers", {})) if "layers" in existing else None
    if stop_after is not None and action in ("pilot", "stage1"):
        if layer_existing_count is not None and layer_existing_count >= stop_after:
            print("KV_SIM_STOP_AFTER=%d already reached by %d valid layers items; exiting 3 without changes" %
                  (stop_after, layer_existing_count))
            return EXIT_STOPPED

    # First successful action creates the run record, after validation passed.
    if run_record is None:
        atomic_write_json(run_path, make_run_record(spec, actual_impl))

    wanted = action_item_ids(spec, action)
    item_count = sum(len(ids) for ids in wanted.values())
    row_count = sum(len(ids) * spec["subtasks"][name]["rowsPerItem"] for name, ids in wanted.items())
    expected_total = spec["totals"].get(action)
    if expected_total is not None:
        if expected_total.get("expectedItems") != item_count or expected_total.get("expectedRows") != row_count:
            raise IntegrityError("derived action totals disagree with plan counts")

    written = []
    skipped = []
    for subtask in P.SUBTASKS_BY_ACTION[action]:
        info = spec["subtasks"][subtask]
        by_dir = results_dir / subtask / "by_item"
        for item_id in wanted[subtask]:
            path = by_dir / (item_id + ".json")
            if item_id in existing[subtask]:
                skipped.append(subtask + "/" + item_id)
                continue
            if delay_ms:
                time.sleep(delay_ms / 1000.0)
            rows = P.rows_for_item(spec, subtask, item_id)
            problems = P.validate_item_rows(spec, subtask, item_id, rows)
            if problems:
                raise RuntimeError("generated item failed its own schema: %s" % "; ".join(problems[:3]))
            atomic_write_json(path, rows)
            existing[subtask][item_id] = rows
            written.append(subtask + "/" + item_id)
            if subtask == "layers" and stop_after is not None:
                current_count = len(existing["layers"])
                if current_count >= stop_after:
                    print("KV_SIM_STOP_AFTER=%d reached with %d valid layers items; exiting 3 without a last marker" %
                          (stop_after, current_count))
                    return EXIT_STOPPED

    # Every expected item of this action must now be present and valid.
    for subtask in P.SUBTASKS_BY_ACTION[action]:
        for item_id in wanted[subtask]:
            if item_id not in existing[subtask]:
                raise RuntimeError("internal error: item %s/%s was not completed" % (subtask, item_id))

    if action == "pilot":
        # Pilot deliberately writes no aggregate CSV and no full-subtask marker.
        pass
    else:
        for subtask in P.SUBTASKS_BY_ACTION[action]:
            write_aggregate_files(spec, results_dir, subtask, existing[subtask])

    # Create consistency only after all of this action's items validated.
    if not consistency_path.exists():
        atomic_write_json(consistency_path, make_consistency_record())

    finished_at = utc_now()
    marker = {
        "action": action,
        "attemptId": attempt_id,
        "status": "ok",
        "finishedAt": finished_at,
        "exitCode": 0,
        "itemCount": item_count,
        "rowCount": row_count,
    }
    atomic_write_json(results_dir / ("last-%s.json" % action), marker)

    print(json.dumps({
        "action": action,
        "attemptId": attempt_id,
        "status": "ok",
        "itemCount": item_count,
        "rowCount": row_count,
        "writtenItems": len(written),
        "skippedItems": len(skipped),
        "simulated": True,
    }, ensure_ascii=False))
    return EXIT_OK


def main(argv=None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    try:
        return run(args)
    except UsageError as exc:
        print("refused: " + str(exc), file=sys.stderr)
        print(USAGE, file=sys.stderr)
        return EXIT_USAGE
    except (P.ProtocolError, IntegrityError) as exc:
        print("integrity error: " + str(exc), file=sys.stderr)
        return EXIT_INTEGRITY
    except Exception as exc:  # unexpected failures are never reported as success
        print("unexpected failure: %s: %s" % (type(exc).__name__, exc), file=sys.stderr)
        return EXIT_INTERNAL


if __name__ == "__main__":
    sys.exit(main())
