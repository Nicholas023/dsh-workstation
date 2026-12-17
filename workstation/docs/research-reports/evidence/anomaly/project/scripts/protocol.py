#!/usr/bin/env python3
"""Fixed simulation protocol for the offline KV Cache sensitivity experiment.

This module uses only the Python standard library.  It never imports torch,
opens a network connection, probes a GPU or calls a model.  Every numeric
value returned by :func:'rows_for_item' is synthetic and comes from a
SHA-256 counter stream keyed by the plan seed, subtask, item and condition.
It is deterministic and has no scientific meaning.
"""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1
PLAN_RELATIVE = "work/plan-Qwen3-0.6B-Base-explore.json"
MANIFEST_RELATIVE = "data/v1/manifest.json"
DEFAULT_DTYPE = "bf16"
DEFAULT_TAG = "v1"
DEFAULT_SPLIT = "explore"
N_SIMULATED = 127

ACTIONS = ("pilot", "stage1", "stage2")
SUBTASKS = ("history", "recall", "layers", "select", "retrieval")
NATURAL_SUBTASKS = ("history", "layers", "select")
RETRIEVAL_SUBTASKS = ("recall", "retrieval")
SUBTASKS_BY_ACTION = {
    "pilot": ("layers",),
    "stage1": ("layers", "history", "recall"),
    "stage2": ("select", "retrieval"),
}
NATURAL_FIELDS = ("doc", "condition", "n", "full_loss", "loss", "delta", "kl")
RETRIEVAL_FIELDS = ("pair", "variant", "condition", "margin", "correct", "clue_visible")


class ProtocolError(Exception):
    """A contract violation that must not be ignored or repaired silently."""

    def __init__(self, message: str, code: str = "protocol_error") -> None:
        super().__init__(message)
        self.code = code


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def canonical_json_bytes(value: Any) -> bytes:
    """Deterministic UTF-8 JSON used for formal item files and metadata."""
    text = json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
    return text.encode("utf-8")


def _reject_constant(token: str) -> None:
    raise ValueError("non-finite JSON constant: " + token)


def load_json_strict(path: Path) -> Any:
    """Read JSON while refusing NaN/Infinity tokens."""
    try:
        raw = path.read_bytes()
    except OSError as exc:
        raise ProtocolError("cannot read %s: %s" % (path.name, exc), "unreadable_file") from exc
    try:
        return json.loads(raw.decode("utf-8"), parse_constant=_reject_constant)
    except (UnicodeDecodeError, ValueError) as exc:
        raise ProtocolError("invalid JSON in %s: %s" % (path.name, exc), "invalid_json") from exc


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def is_finite_number(value: Any) -> bool:
    return _is_number(value) and math.isfinite(float(value))


def _require_text(mapping: dict, key: str) -> str:
    value = mapping.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ProtocolError("plan field %s must be a non-empty string" % key, "invalid_plan")
    return value


def _is_safe_token(value: str) -> bool:
    if not value or value in (".", ".."):
        return False
    if any(ch in value for ch in ("/", "\\", ":", "\x00")):
        return False
    return all(ch.isalnum() or ch in "._-" for ch in value)


def _safe_token(value: Any, label: str) -> str:
    if not isinstance(value, str) or not _is_safe_token(value):
        raise ProtocolError("%s must be one path-safe token: %r" % (label, value), "invalid_plan")
    return value


def _int_value(value: Any, label: str, minimum: int = 0) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise ProtocolError("%s must be an integer >= %d" % (label, minimum), "invalid_plan")
    return value


def load_plan_and_manifest(root: Path) -> tuple[dict, dict, str]:
    """Read the two fixed inputs below cwd and return (plan, manifest, sha)."""
    plan_path = root / PLAN_RELATIVE
    manifest_path = root / MANIFEST_RELATIVE
    if not plan_path.is_file():
        raise ProtocolError("missing plan: %s" % PLAN_RELATIVE, "missing_plan")
    if not manifest_path.is_file():
        raise ProtocolError("missing manifest: %s" % MANIFEST_RELATIVE, "missing_manifest")
    try:
        manifest_raw = manifest_path.read_bytes()
    except OSError as exc:
        raise ProtocolError("cannot read manifest: %s" % exc, "unreadable_file") from exc
    try:
        manifest = json.loads(manifest_raw.decode("utf-8"), parse_constant=_reject_constant)
    except (UnicodeDecodeError, ValueError) as exc:
        raise ProtocolError("invalid JSON in manifest: %s" % exc, "invalid_json") from exc
    plan = load_json_strict(plan_path)
    if not isinstance(plan, dict) or not isinstance(manifest, dict):
        raise ProtocolError("plan and manifest must be JSON objects", "invalid_plan")
    return plan, manifest, sha256_bytes(manifest_raw)


def verify_implementation(root: Path, implementation: Any) -> dict:
    """Check actual hashes under cwd/scripts against plan.implementation."""
    if not isinstance(implementation, dict) or not implementation:
        raise ProtocolError("plan.implementation must be a non-empty object", "invalid_plan")
    plain = {}
    for key in implementation:
        plain[str(key)] = implementation.get(key)
    missing = [name for name in ("protocol.py", "run_experiment.py") if name not in plain]
    if missing:
        raise ProtocolError("plan.implementation is missing %s" % ", ".join(missing), "invalid_plan")
    scripts = (root / "scripts").resolve()
    actual = {}
    for name in sorted(plain):
        digest = plain[name]
        if not isinstance(digest, str) or len(digest) != 64:
            raise ProtocolError("plan.implementation[%r] must be a sha256 hex string" % name, "invalid_plan")
        rel = Path(name)
        if rel.is_absolute() or ".." in rel.parts:
            raise ProtocolError("implementation name is not a safe relative path: %r" % name, "invalid_plan")
        path = (scripts / rel).resolve()
        if scripts not in path.parents:
            raise ProtocolError("implementation file escapes scripts/: %r" % name, "invalid_plan")
        if not path.is_file():
            raise ProtocolError("implementation file is missing: scripts/%s" % name, "missing_implementation")
        got = sha256_file(path)
        if got != digest.lower():
            raise ProtocolError("implementation hash mismatch for scripts/%s" % name, "implementation_mismatch")
        actual[name] = got
    return actual


def derive_spec(plan: dict, manifest: dict, manifest_sha256: str) -> dict:
    """Validate plan/manifest pair and derive the expected item scope."""
    if not isinstance(plan, dict) or not isinstance(manifest, dict):
        raise ProtocolError("plan and manifest must be JSON objects", "invalid_plan")

    model = _require_text(plan, "model")
    revision = _require_text(plan, "revision")
    if not _is_safe_token(model):
        raise ProtocolError("plan model is not a path-safe token", "invalid_plan")
    split = _safe_token(plan.get("split", DEFAULT_SPLIT), "plan split")
    dtype = _safe_token(plan.get("dtype", DEFAULT_DTYPE), "plan dtype")
    tag = _safe_token(plan.get("tag", DEFAULT_TAG), "plan tag")

    declared_data = _require_text(plan, "data").lower()
    if declared_data != manifest_sha256.lower():
        raise ProtocolError("plan.data does not match the manifest file SHA-256", "manifest_mismatch")

    protocol = plan.get("protocol")
    mprotocol = manifest.get("protocol")
    if not isinstance(protocol, dict) or not isinstance(mprotocol, dict):
        raise ProtocolError("plan.protocol and manifest.protocol must be objects", "invalid_plan")

    seed = protocol.get("seed", mprotocol.get("seed"))
    if isinstance(seed, bool) or not isinstance(seed, int):
        raise ProtocolError("protocol.seed must be an integer", "invalid_plan")
    if "seed" in mprotocol and mprotocol.get("seed") != seed:
        raise ProtocolError("manifest.protocol.seed differs from plan.protocol.seed", "protocol_mismatch")

    distances_raw = mprotocol.get("distances", protocol.get("distances"))
    if not isinstance(distances_raw, list) or not distances_raw:
        raise ProtocolError("manifest.protocol.distances must be a non-empty list", "invalid_plan")
    distances = []
    for value in distances_raw:
        if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
            raise ProtocolError("distances must be positive integers", "invalid_plan")
        if value in distances:
            raise ProtocolError("duplicate distance %r" % value, "invalid_plan")
        distances.append(value)
    if isinstance(protocol.get("distances"), list) and protocol.get("distances") != distances:
        raise ProtocolError("plan.protocol.distances differs from manifest.protocol.distances", "protocol_mismatch")

    suites_raw = protocol.get("suites")
    if not isinstance(suites_raw, dict):
        raise ProtocolError("plan.protocol.suites must be an object", "invalid_plan")
    suites = {}
    for name in SUBTASKS:
        values = suites_raw.get(name)
        if not isinstance(values, list) or not values:
            raise ProtocolError("protocol.suites.%s must be a non-empty list" % name, "invalid_plan")
        if any(not isinstance(v, str) or not v for v in values):
            raise ProtocolError("protocol.suites.%s entries must be non-empty strings" % name, "invalid_plan")
        if len(set(values)) != len(values):
            raise ProtocolError("protocol.suites.%s contains duplicates" % name, "invalid_plan")
        suites[name] = list(values)

    counts = plan.get("counts")
    if not isinstance(counts, dict):
        raise ProtocolError("plan.counts must be an object", "invalid_plan")

    documents = manifest.get("documents")
    if not isinstance(documents, list) or not documents:
        raise ProtocolError("manifest.documents must be a non-empty list", "invalid_manifest")
    all_ids = set()
    docs = []
    for entry in documents:
        if not isinstance(entry, dict):
            raise ProtocolError("manifest document entry must be an object", "invalid_manifest")
        doc_id = entry.get("id")
        domain = entry.get("domain")
        doc_split = entry.get("split")
        if not isinstance(doc_id, str) or not _is_safe_token(doc_id):
            raise ProtocolError("bad document id: %r" % (doc_id,), "invalid_manifest")
        if doc_id in all_ids:
            raise ProtocolError("duplicate document id: %s" % doc_id, "invalid_manifest")
        all_ids.add(doc_id)
        if not isinstance(domain, str) or not domain.strip():
            raise ProtocolError("document %s has no domain" % doc_id, "invalid_manifest")
        if not isinstance(doc_split, str) or not doc_split:
            raise ProtocolError("document %s has no split" % doc_id, "invalid_manifest")
        if doc_split == split:
            docs.append({"id": doc_id, "domain": domain})
    if not docs:
        raise ProtocolError("no manifest documents for split %s" % split, "invalid_manifest")

    doc_ids = [d["id"] for d in docs]
    en_docs = [d for d in docs if d["domain"] == "en"]
    pairs = []
    for doc in en_docs:
        for distance in distances:
            pair_id = "%s-d%d" % (doc["id"], distance)
            if not _is_safe_token(pair_id):
                raise ProtocolError("pair id is not path-safe: %r" % pair_id, "invalid_plan")
            pairs.append({"id": pair_id, "doc": doc["id"], "distance": distance})
    if not pairs:
        raise ProtocolError("no English non-fiction documents to form retrieval pairs", "invalid_manifest")
    if len({p["id"] for p in pairs}) != len(pairs):
        raise ProtocolError("derived pair ids are not unique", "invalid_plan")
    pair_ids = [p["id"] for p in pairs]

    def count_for(name: str) -> dict:
        value = counts.get(name)
        if not isinstance(value, dict):
            raise ProtocolError("plan.counts.%s missing" % name, "invalid_plan")
        return value

    for name in SUBTASKS:
        right_ids = pair_ids if name in RETRIEVAL_SUBTASKS else doc_ids
        variants = 2 if name in RETRIEVAL_SUBTASKS else 1
        want_items = len(right_ids)
        want_rows = want_items * variants * len(suites[name])
        got = count_for(name)
        if got.get("items") != want_items:
            raise ProtocolError("plan.counts.%s.items=%r, derived %d" % (name, got.get("items"), want_items), "count_mismatch")
        if got.get("rows") != want_rows:
            raise ProtocolError("plan.counts.%s.rows=%r, derived %d" % (name, got.get("rows"), want_rows), "count_mismatch")

    subtasks = {}
    for name in SUBTASKS:
        retrieval = name in RETRIEVAL_SUBTASKS
        ids = pair_ids if retrieval else doc_ids
        variants = 2 if retrieval else 1
        per_item = variants * len(suites[name])
        subtasks[name] = {
            "kind": "retrieval" if retrieval else "natural",
            "action": "stage2" if name in ("select", "retrieval") else "stage1",
            "itemIds": list(ids),
            "conditions": list(suites[name]),
            "variants": variants,
            "rowsPerItem": per_item,
            "expectedItems": len(ids),
            "expectedRows": per_item * len(ids),
            "pairs": {p["id"]: p for p in pairs} if retrieval else {},
        }

    if "zh-01" in doc_ids:
        pilot_item = "zh-01"
    else:
        zh_ids = [d["id"] for d in docs if d["domain"] == "zh"]
        pilot_item = zh_ids[0] if zh_ids else doc_ids[0]
    pilot_rows = len(suites["layers"])

    stage1_items = sum(subtasks[n]["expectedItems"] for n in ("history", "recall", "layers"))
    stage1_rows = sum(subtasks[n]["expectedRows"] for n in ("history", "recall", "layers"))
    stage2_items = sum(subtasks[n]["expectedItems"] for n in ("select", "retrieval"))
    stage2_rows = sum(subtasks[n]["expectedRows"] for n in ("select", "retrieval"))
    totals = {
        "pilot": {"expectedItems": 1, "expectedRows": pilot_rows},
        "stage1": {"expectedItems": stage1_items, "expectedRows": stage1_rows},
        "stage2": {"expectedItems": stage2_items, "expectedRows": stage2_rows},
        "all": {"expectedItems": stage1_items + stage2_items, "expectedRows": stage1_rows + stage2_rows},
    }

    return {
        "schemaVersion": SCHEMA_VERSION,
        "model": model,
        "revision": revision,
        "dtype": dtype,
        "tag": tag,
        "split": split,
        "seed": seed,
        "dataset": manifest_sha256.lower(),
        "implementation": {str(k): str(v).lower() for k, v in plan.get("implementation", {}).items()},
        "protocol": protocol,
        "manifestProtocol": mprotocol,
        "suites": suites,
        "distances": distances,
        "docs": docs,
        "docById": {d["id"]: d for d in docs},
        "pairs": pairs,
        "pairIds": pair_ids,
        "pilotItem": pilot_item,
        "counts": counts,
        "subtasks": subtasks,
        "totals": totals,
    }


# ---------------------------------------------------------------------------
# Deterministic synthetic values
# ---------------------------------------------------------------------------

_SEED_DOMAIN = b"dsh-workstation-research-sim\x00v1\x00"


def _u(seed: int, *parts: object) -> float:
    h = hashlib.sha256(_SEED_DOMAIN)
    for part in (seed,) + parts:
        h.update(str(part).encode("utf-8"))
        h.update(b"\x1f")
    return int.from_bytes(h.digest()[:8], "big") / float(1 << 64)


_DOMAIN_LOSS = {"zh": 2.85, "en": 2.45, "fiction": 2.95, "code": 1.75}
_HISTORY_COEF = {"R128": 0.28, "R512": 0.10, "R1024": 0.045, "R2048": 0.018}
_HISTORY_JITTER = {"R128": 0.06, "R512": 0.03, "R1024": 0.02, "R2048": 0.024}
_SELECT_BASE = {
    "B": (1.4, 0.9),
    "C": (0.045, 0.05),
    "D17": (0.07, 0.10),
    "D41": (0.075, 0.10),
    "D89": (0.08, 0.11),
    "E": (0.06, 0.09),
    "F": (0.05, 0.08),
    "G": (0.055, 0.09),
}
_VIS_QUALITY = {
    "A": 1.0,
    "B": 0.32,
    "C": 0.50,
    "D17": 0.45,
    "D41": 0.48,
    "D89": 0.42,
    "E": 0.44,
    "F": 0.55,
    "G": 0.50,
}


def _full_loss(spec: dict, doc_id: str) -> float:
    domain = spec["docById"][doc_id]["domain"]
    base = _DOMAIN_LOSS.get(domain, 2.6)
    return round(base + (_u(spec["seed"], "full_loss", doc_id) - 0.5) * 0.9, 6)


def _kl_from_delta(spec: dict, subtask: str, doc_id: str, condition: str, delta: float) -> float:
    if condition == "A":
        return 0.0
    scale = 0.5 + 0.6 * _u(spec["seed"], "kl_scale", subtask, doc_id, condition)
    value = abs(delta) * scale + 0.0002 + 0.0006 * _u(spec["seed"], "kl_noise", subtask, doc_id, condition)
    return round(max(0.0, value), 6)


def _natural_delta(spec: dict, subtask: str, doc_id: str, condition: str) -> float:
    seed = spec["seed"]
    gain = 0.6 + 0.8 * _u(seed, "doc_gain", doc_id)
    if subtask == "history":
        coef = _HISTORY_COEF.get(condition)
        if coef is None:
            digits = "".join(ch for ch in condition if ch.isdigit())
            keep = int(digits) if digits else 1
            coef = max(0.001, 0.9 * (keep / 1024.0) ** -0.85 * 0.045)
        amplitude = _HISTORY_JITTER.get(condition, max(0.005, coef * 0.35))
        return coef * gain + (2.0 * _u(seed, "delta", subtask, doc_id, condition) - 1.0) * amplitude
    if subtask == "layers":
        if condition == "B":
            return (1.2 + 0.9 * _u(seed, "layers_B_level", doc_id)) * gain + (2.0 * _u(seed, "delta", subtask, doc_id, condition) - 1.0) * 0.18
        if condition.startswith("L") and condition[1:].isdigit():
            layer_base = 0.006 + 0.30 * (_u(seed, "layer_sens", condition) ** 1.8)
            return layer_base * gain + (2.0 * _u(seed, "delta", subtask, doc_id, condition) - 1.0) * 0.022
        return 0.05 * gain + (2.0 * _u(seed, "delta", subtask, doc_id, condition) - 1.0) * 0.01
    if subtask == "select":
        lo, span = _SELECT_BASE.get(condition, (0.05, 0.08))
        return (lo + span * _u(seed, "select_level", condition)) * gain + (2.0 * _u(seed, "delta", subtask, doc_id, condition) - 1.0) * 0.011
    raise ProtocolError("no synthetic delta rule for %s/%s" % (subtask, condition), "protocol_error")


def natural_row(spec: dict, subtask: str, doc_id: str, condition: str) -> dict:
    full = _full_loss(spec, doc_id)
    if condition == "A":
        return {"doc": doc_id, "condition": condition, "n": N_SIMULATED,
                "full_loss": full, "loss": full, "delta": 0.0, "kl": 0.0}
    delta = round(_natural_delta(spec, subtask, doc_id, condition), 6)
    loss = round(full + delta, 6)
    delta = round(loss - full, 6)
    if delta == 0.0:
        delta = 0.0
    kl = _kl_from_delta(spec, subtask, doc_id, condition, delta)
    return {"doc": doc_id, "condition": condition, "n": N_SIMULATED,
            "full_loss": full, "loss": loss, "delta": delta, "kl": kl}


def _clue_visible(spec: dict, subtask: str, pair_id: str, variant: int, condition: str, distance: int) -> bool:
    if condition == "A":
        return True
    keep = spec["protocol"].get("keep", 512)
    if not isinstance(keep, int) or isinstance(keep, bool):
        keep = 512
    if condition == "B":
        return distance <= keep
    max_distance = max(spec["distances"])
    quality = _VIS_QUALITY.get(condition, 0.45)
    probability = quality * max(0.05, 1.0 - distance / float(max_distance * 1.5))
    return _u(spec["seed"], "visible", subtask, pair_id, variant, condition) < probability


def retrieval_row(spec: dict, subtask: str, pair_id: str, variant: int, condition: str) -> dict:
    meta = spec["subtasks"][subtask]["pairs"][pair_id]
    distance = meta["distance"]
    visible = _clue_visible(spec, subtask, pair_id, variant, condition, distance)
    if condition == "A":
        margin = round(2.5 + 4.0 * _u(spec["seed"], "margin_A", subtask, pair_id, variant), 3)
    elif _u(spec["seed"], "tie", subtask, pair_id, variant, condition) < 0.012:
        margin = 0.0
    else:
        quality = _VIS_QUALITY.get(condition, 0.45)
        bias = (0.9 if visible else -0.45) * (0.7 + quality)
        noise = (2.0 * _u(spec["seed"], "margin", subtask, pair_id, variant, condition) - 1.0) * 1.5
        value = bias + noise
        if abs(value) < 0.04:
            value = 0.04 if value >= 0 else -0.04
        margin = round(value, 3)
    if margin > 0:
        correct = 1.0
    elif margin == 0:
        correct = 0.5
    else:
        correct = 0.0
    return {"pair": pair_id, "variant": variant, "condition": condition,
            "margin": margin, "correct": correct, "clue_visible": bool(visible)}


def rows_for_item(spec: dict, subtask: str, item_id: str) -> list:
    """Return the canonical rows for one formal item (all conditions)."""
    info = spec["subtasks"].get(subtask)
    if info is None:
        raise ProtocolError("unknown subtask: %r" % subtask, "unknown_subtask")
    if item_id not in info["itemIds"]:
        raise ProtocolError("item %s is not expected in %s" % (item_id, subtask), "unknown_item")
    if info["kind"] == "natural":
        return [natural_row(spec, subtask, item_id, condition) for condition in info["conditions"]]
    rows = []
    for variant in (0, 1):
        for condition in info["conditions"]:
            rows.append(retrieval_row(spec, subtask, item_id, variant, condition))
    return rows


# ---------------------------------------------------------------------------
# Validation of on-disk formal items (unknown extra fields are tolerated)
# ---------------------------------------------------------------------------

def validate_item_rows(spec: dict, subtask: str, item_id: str, rows: Any) -> list:
    """Return a list of schema problems for one item; empty means valid."""
    errors = []
    info = spec["subtasks"].get(subtask)
    if info is None:
        return ["unknown subtask"]
    if item_id not in info["itemIds"]:
        return ["item id is not expected"]
    if not isinstance(rows, list):
        return ["item JSON must be an array"]
    conditions = list(info["conditions"])
    if info["kind"] == "natural":
        expected = len(conditions)
        if len(rows) != expected:
            errors.append("expected %d rows, got %d" % (expected, len(rows)))
        seen = set()
        for index, row in enumerate(rows):
            where = "row %d" % index
            if not isinstance(row, dict):
                errors.append("%s is not an object" % where)
                continue
            if row.get("doc") != item_id:
                errors.append("%s doc must be %s" % (where, item_id))
            condition = row.get("condition")
            if condition not in conditions:
                errors.append("%s has unexpected condition %r" % (where, condition))
            elif condition in seen:
                errors.append("%s duplicates condition %r" % (where, condition))
            else:
                seen.add(condition)
            n_value = row.get("n")
            if isinstance(n_value, bool) or not _is_number(n_value) or float(n_value) != 127.0:
                errors.append("%s n must be 127" % where)
            for field in ("full_loss", "loss", "delta", "kl"):
                if not is_finite_number(row.get(field)):
                    errors.append("%s %s must be a finite number" % (where, field))
        missing = [c for c in conditions if c not in seen]
        if missing:
            errors.append("missing condition(s): " + ", ".join(missing))
    else:
        variants = (0, 1)
        expected = len(conditions) * len(variants)
        if len(rows) != expected:
            errors.append("expected %d rows, got %d" % (expected, len(rows)))
        seen_keys = set()
        for index, row in enumerate(rows):
            where = "row %d" % index
            if not isinstance(row, dict):
                errors.append("%s is not an object" % where)
                continue
            if row.get("pair") != item_id:
                errors.append("%s pair must be %s" % (where, item_id))
            variant = row.get("variant")
            if isinstance(variant, bool) or not _is_number(variant) or float(variant) not in (0.0, 1.0):
                errors.append("%s variant must be 0 or 1" % where)
            else:
                variant = int(variant)
            condition = row.get("condition")
            if condition not in conditions:
                errors.append("%s has unexpected condition %r" % (where, condition))
            elif variant in variants:
                key = (variant, condition)
                if key in seen_keys:
                    errors.append("%s duplicates (variant=%d, condition=%s)" % (where, variant, condition))
                seen_keys.add(key)
            margin = row.get("margin")
            if not is_finite_number(margin):
                errors.append("%s margin must be a finite number" % where)
            correct = row.get("correct")
            if isinstance(correct, bool) or not _is_number(correct) or float(correct) not in (0.0, 0.5, 1.0):
                errors.append("%s correct must be 0, 0.5 or 1" % where)
            if not isinstance(row.get("clue_visible"), bool):
                errors.append("%s clue_visible must be a boolean" % where)
        missing = []
        for variant in variants:
            for condition in conditions:
                if (variant, condition) not in seen_keys:
                    missing.append("(%d,%s)" % (variant, condition))
        if missing:
            errors.append("missing (variant,condition): " + ", ".join(missing))
    return errors
