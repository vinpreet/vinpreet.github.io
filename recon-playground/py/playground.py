"""Glue between the recon playground page and the recon-kit library (runs inside Pyodide).

Everything here calls recon-kit's public API; nothing in the matching logic is reimplemented.
"""

from __future__ import annotations

import io
import json
import re
import time
from datetime import date, datetime
from pathlib import Path

import pandas as pd

import recon_kit
from recon_kit import (
    MatchType,
    ReconConfig,
    ReconConfigError,
    ReconInputError,
    SourceSpec,
    reconcile_files,
    to_frames,
    write_excel,
)
from recon_kit.loader import read_table
from recon_kit.synthetic import DEMO_TOML, demo_config, payments_scenario

VERSION = recon_kit.__version__
_state: dict = {}

# What the synthetic scenario plants, in plain English (see recon_kit/synthetic.py).
PLANTED = [
    ("exact", "Exact matches", "Normal payments, plus late postings and re-presented cheques"),
    ("within_tolerance", "Within tolerance", "Bank rounding / fee differences of 1-2 cents"),
    ("many_to_one", "Many-to-one", "Batched deposits: several invoices paid in one bank credit"),
    ("one_to_many", "One-to-many", "Split payments: one invoice paid in two bank credits"),
    ("key_mismatch", "Reference mismatch", "Customer number mistyped on the bank side"),
    ("reversal_pairs", "Reversal pairs", "Returned items that bounced and were reversed"),
    ("outside_window", "Outside date window", "A month-end payment the bank posted 9 days later"),
    ("unmatched_left", "Unmatched ledger", "Never received (6) and short-paid (3)"),
    ("unmatched_right", "Unmatched bank", "Credits with no ledger entry (4) and short-paid credits (3)"),
    ("skipped_left", "Skipped ledger rows", "A voided ledger line with no amount"),
]


def _found(summary: dict) -> dict[str, int]:
    by_type = summary["by_type"]
    return {
        "exact": by_type.get(MatchType.EXACT, 0),
        "within_tolerance": by_type.get(MatchType.TOLERANCE, 0),
        "many_to_one": by_type.get(MatchType.MANY_TO_ONE, 0),
        "one_to_many": by_type.get(MatchType.ONE_TO_MANY, 0),
        "key_mismatch": by_type.get(MatchType.KEY_MISMATCH, 0),
        "reversal_pairs": summary["reversal_pairs"],
        "outside_window": summary["outside_window_matches"],
        "unmatched_left": summary["unmatched_left"],
        "unmatched_right": summary["unmatched_right"],
        "skipped_left": summary["skipped_left"],
    }


def _cell(value):
    if value is None:
        return None
    if isinstance(value, (datetime, pd.Timestamp)):
        return value.strftime("%Y-%m-%d")
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, float) and value != value:  # NaN
        return None
    if hasattr(value, "item"):  # numpy scalar
        return value.item()
    return value


def _table(df: pd.DataFrame) -> dict:
    return {
        "columns": [str(c) for c in df.columns],
        "rows": [[_cell(v) for v in row] for row in df.itertuples(index=False, name=None)],
    }


def _payload(result, config: ReconConfig, elapsed_ms: float, expected: dict | None = None) -> str:
    s = result.summary()
    frames = to_frames(result)
    by_type = [
        {"type": str(kind), "label": kind.label, "count": s["by_type"].get(kind, 0)} for kind in MatchType
    ]
    out = {
        "ok": True,
        "version": VERSION,
        "elapsed_ms": round(elapsed_ms, 1),
        "summary": {k: v for k, v in s.items() if k != "by_type"},
        "fully_reconciled": result.is_fully_reconciled,
        "by_type": by_type,
        "config": {
            "tolerance": config.tolerance,
            "date_window_days": config.date_window_days,
            "left": config.left.label,
            "right": config.right.label,
        },
        "tables": {
            name: _table(frames[name]) for name in ("unmatched_left", "unmatched_right", "matched", "reversals")
        },
    }
    if expected is not None:
        found = _found(s)
        out["planted"] = [
            {"key": k, "label": label, "what": what, "planted": expected[k], "found": found[k]}
            for k, label, what in PLANTED
        ]
    return json.dumps(out, default=str)


def _error(exc: Exception) -> str:
    return json.dumps({"ok": False, "error": str(exc), "kind": type(exc).__name__})


# ------------------------------------------------------------------ sample scenario


def run_sample(seed: int) -> str:
    scenario = payments_scenario(seed=int(seed))
    config = demo_config()
    t0 = time.perf_counter()
    result = reconcile_files(scenario.ledger, scenario.bank, config)
    elapsed = (time.perf_counter() - t0) * 1000
    _state.update(result=result, title=f"Payments vs Bank (sample, seed {int(seed)})", scenario=scenario)
    return _payload(result, config, elapsed, expected=scenario.expected)


def sample_csv(which: str) -> str:
    scenario = _state.get("scenario") or payments_scenario()
    df = scenario.ledger if which == "ledger" else scenario.bank
    return df.to_csv(index=False)


def write_sample_files(seed: int, folder: str = "/uploads") -> str:
    """Write the sample scenario as CSV files so the upload flow can be tried without your own data."""
    scenario = payments_scenario(seed=int(seed))
    base = Path(folder)
    base.mkdir(parents=True, exist_ok=True)
    left, right = base / "left_ledger.csv", base / "right_bank_statement.csv"
    scenario.ledger.to_csv(left, index=False)
    scenario.bank.to_csv(right, index=False)
    return json.dumps({"left": str(left), "right": str(right), "demo_toml": DEMO_TOML})


# ------------------------------------------------------------------ your own files

# Header-name heuristics, most specific tier first. Only used to pre-fill the column pickers.
_GUESS = {
    "amount": [r"\bamount\b|\bamt\b", r"\b(total|value|net|sum|paid)\b"],
    "date": [r"\bdate\b", r"\b(posted|posting|paid on|when)\b"],
    "key": [r"\bid\b|\bcustomer (no|number|ref)\b", r"\b(invoice|inv|account|acct)\b", r"\b(ref|reference|key|number|no)\b"],
    "name": [r"\bname\b", r"\b(description|desc|payee|payer|memo|narrative|counterparty|details)\b"],
}


def _guess(columns: list[str]) -> dict[str, str | None]:
    picked: dict[str, str | None] = {}
    taken: set[str] = set()
    normalised = {c: re.sub(r"[_\-.]+", " ", c.lower()) for c in columns}
    for role in ("amount", "date", "key", "name"):
        choice = None
        for tier in _GUESS[role]:
            choice = next((c for c in columns if c not in taken and re.search(tier, normalised[c])), None)
            if choice:
                break
        picked[role] = choice
        if choice:
            taken.add(choice)
    return picked


def inspect_file(path: str) -> str:
    try:
        df = read_table(path)
    except ReconInputError as exc:
        return _error(exc)
    columns = [str(c).strip() for c in df.columns]
    df.columns = columns
    preview = df.head(5).astype(object).where(df.head(5).notna(), None)
    return json.dumps(
        {
            "ok": True,
            "columns": columns,
            "rows": len(df),
            "guess": _guess(columns),
            "preview": _table(preview),
        },
        default=str,
    )


def run_files(options_json: str) -> str:
    opts = json.loads(options_json)
    try:
        specs = {}
        for side in ("left", "right"):
            o = opts[side]
            pattern = (o.get("key_pattern") or "").strip() or None
            if pattern:
                try:
                    re.compile(pattern)
                except re.error as exc:
                    raise ReconConfigError(f"{o.get('label') or side}: invalid key pattern: {exc}") from None
            specs[side] = SourceSpec(
                key=o["key"],
                amount=o["amount"],
                date=o.get("date") or None,
                name=o.get("name") or None,
                label=(o.get("label") or "").strip() or side.title(),
                key_pattern=pattern,
                sign=-1 if o.get("flip_sign") else 1,
            )
        window = opts.get("date_window_days")
        config = ReconConfig(
            left=specs["left"],
            right=specs["right"],
            tolerance=float(opts.get("tolerance") or 0),
            date_window_days=int(window) if window not in (None, "") else None,
        )
        t0 = time.perf_counter()
        result = reconcile_files(opts["left"]["path"], opts["right"]["path"], config)
        elapsed = (time.perf_counter() - t0) * 1000
    except (ReconInputError, ReconConfigError, ValueError, KeyError) as exc:
        return _error(exc)
    _state.update(result=result, title=f"{config.left.label} vs {config.right.label}", scenario=None)
    return _payload(result, config, elapsed)


# ------------------------------------------------------------------ Excel report


def excel_report() -> bytes:
    """Run recon-kit's write_excel and hand the workbook bytes back to JavaScript.

    write_excel() takes a file path, so it writes into Pyodide's in-memory file
    system (nothing touches disk or network) and the bytes are read into a BytesIO.
    """
    result = _state["result"]
    path = write_excel(result, "/tmp/recon-playground/report.xlsx", title=_state.get("title", "Reconciliation"))
    buffer = io.BytesIO(path.read_bytes())
    path.unlink()
    return buffer.getvalue()
