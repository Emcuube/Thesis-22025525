"""Comparable classification metrics and validation-only model selection.

The four targets are ordinal environmental-risk levels, not clinical disease
ground truth. Primary scores exclude unknown and out-of-profile contexts. MAE,
MSE and RMSE refer only to errors in ordinal severity steps 0/1/2; disease IDs
are never treated as a regression response. These supplemental distances do
not turn classification into diagnostic regression; R² is not calculated.
"""
from __future__ import annotations

from time import perf_counter
from typing import Any

import numpy as np
import pandas as pd
from sklearn.metrics import (
    accuracy_score, average_precision_score, balanced_accuracy_score,
    confusion_matrix, f1_score, precision_score, recall_score,
)

from .rules import DISEASE_KEYS


SCORE_COLUMNS = (
    "accuracy", "macro_f1", "balanced_accuracy", "precision_risk", "recall_risk",
    "f1_risk", "pr_auc", "log_loss", "brier_multiclass", "severity_mae",
    "severity_mse", "severity_rmse",
)
SELECTION_RULE = (
    "Validation only: maximize the equally weighted mean of four head Macro-F1 scores; "
    "within 0.005 prefer greater warning recall, then lower inference latency, then model name."
)


def _validate_probabilities(probabilities: np.ndarray, n_rows: int) -> np.ndarray:
    values = np.asarray(probabilities, dtype=float)
    expected = (n_rows, len(DISEASE_KEYS), 3)
    if values.shape != expected:
        raise ValueError(f"Expected probabilities shaped {expected}, got {values.shape}.")
    if not np.isfinite(values).all() or (values < 0).any() or (values > 1).any():
        raise ValueError("Class probabilities must be finite and between zero and one.")
    if not np.allclose(values.sum(axis=-1), 1.0, atol=1e-5):
        raise ValueError("Class probabilities must sum to one for every head and row.")
    return values


def _assessed(frame: pd.DataFrame, key: str) -> tuple[np.ndarray, np.ndarray]:
    target, status = f"risk_{key}_level", f"risk_{key}_status"
    if target not in frame or status not in frame:
        raise ValueError(f"Evaluation requires both {target} and {status}.")
    known = frame[status].eq("assessed") & frame[target].notna()
    numeric = frame.loc[known, target].to_numpy(dtype=float)
    if not np.isin(numeric, [0, 1, 2]).all():
        raise ValueError(f"Assessed targets for {key} must be 0, 1, or 2.")
    truth = numeric.astype(int)
    return known.to_numpy(), truth


def evaluate_probabilities(
    probabilities: np.ndarray,
    frame: pd.DataFrame,
    *,
    model_name: str,
    dataset_name: str,
    train_seconds: float = np.nan,
    inference_ms_per_row: float = np.nan,
) -> pd.DataFrame:
    """Return four rows of scores, including explicit support for every level.

    ``pr_auc`` uses average precision for the binary event severity >= 1. It is
    unavailable when the reference contains only one binary class. Macro-F1 uses
    the union of observed and predicted levels, as in sklearn's default; a level
    absent from reference data is explicitly listed and cannot be validated.
    Multiclass Brier is mean(sum((probability - one_hot)^2)), range [0, 2].
    Severity MAE/MSE/RMSE are optional distances on ordinal scores 0/1/2,
    with equally spaced levels assumed for this summary, not clinical units.
    """
    values = _validate_probabilities(probabilities, len(frame))
    predictions = values.argmax(axis=-1)
    records: list[dict[str, Any]] = []
    for index, key in enumerate(DISEASE_KEYS):
        mask, truth = _assessed(frame, key)
        guess, scores = predictions[mask, index], values[mask, index]
        supports = np.bincount(truth, minlength=3)
        record = {
            "model": model_name, "dataset": dataset_name, "risk": key,
            "n_applicable": len(truth), "n_excluded": int(len(frame) - mask.sum()),
            "support_low": int(supports[0]), "support_warning": int(supports[1]),
            "support_high": int(supports[2]), "n_classes_observed": int((supports > 0).sum()),
            "missing_truth_levels": ";".join(str(i) for i, n in enumerate(supports) if n == 0),
            "high_level_evaluable": bool(supports[2] > 0),
            "train_seconds": train_seconds, "inference_ms_per_row": inference_ms_per_row,
        }
        if not len(truth):
            record.update({column: np.nan for column in SCORE_COLUMNS})
            record.update(missed_warnings=0, false_warnings=0, false_high_alerts=0, n_errors=0)
            records.append(record)
            continue
        warning_truth, warning_guess = truth > 0, guess > 0
        has_warning = bool(warning_truth.any())
        has_predicted_warning = bool(warning_guess.any())
        warning_f1_evaluable = has_warning or has_predicted_warning
        chosen_scores = scores[np.arange(len(truth)), truth].clip(1e-15, 1.0)
        one_hot = np.eye(3)[truth]
        severity_errors = truth - guess
        severity_mse = float(np.square(severity_errors).mean())
        record.update({
            "accuracy": accuracy_score(truth, guess),
            "macro_f1": f1_score(truth, guess, average="macro", zero_division=0),
            "balanced_accuracy": balanced_accuracy_score(truth, guess) if len(np.unique(truth)) > 1 else np.nan,
            "precision_risk": precision_score(warning_truth, warning_guess, zero_division=0)
                              if warning_f1_evaluable else np.nan,
            "recall_risk": recall_score(warning_truth, warning_guess, zero_division=0)
                           if has_warning else np.nan,
            "f1_risk": f1_score(warning_truth, warning_guess, zero_division=0)
                       if warning_f1_evaluable else np.nan,
            "pr_auc": average_precision_score(warning_truth, scores[:, 1:].sum(axis=-1))
                      if len(np.unique(warning_truth)) == 2 else np.nan,
            "log_loss": float(-np.log(chosen_scores).mean()),
            "brier_multiclass": float(np.square(scores - one_hot).sum(axis=-1).mean()),
            "severity_mae": float(np.abs(severity_errors).mean()),
            "severity_mse": severity_mse,
            "severity_rmse": float(np.sqrt(severity_mse)),
            "missed_warnings": int((warning_truth & ~warning_guess).sum()),
            "false_warnings": int((~warning_truth & warning_guess).sum()),
            "false_high_alerts": int(((truth < 2) & (guess == 2)).sum()),
            "n_errors": int((truth != guess).sum()),
        })
        records.append(record)
    return pd.DataFrame(records)


def evaluate_predictor(predictor: Any, frame: pd.DataFrame, *, model_name: str, dataset_name: str) -> pd.DataFrame:
    """Evaluate one model using the same probability contract for all families."""
    started = perf_counter()
    probabilities = predictor.probabilities(frame)
    elapsed = perf_counter() - started
    metadata = getattr(predictor, "metadata", {})
    seconds = metadata.get("training_seconds", metadata.get("train_seconds", np.nan))
    return evaluate_probabilities(
        probabilities, frame, model_name=model_name, dataset_name=dataset_name,
        train_seconds=float(seconds) if seconds is not None else np.nan,
        inference_ms_per_row=(elapsed * 1000 / len(frame)) if len(frame) else np.nan,
    )


def summarize_scores(per_head: pd.DataFrame) -> pd.DataFrame:
    """Average heads equally, rather than weighting by their unequal row counts.

    Primary Macro-F1 is NaN when any of the four heads has no evaluation support;
    such a candidate is ineligible for selection. Other metric means include only
    evaluable heads, and their coverage is retained in ``n_heads_<metric>``.
    """
    required = {"model", "dataset", "risk", "n_applicable", *SCORE_COLUMNS}
    missing = required.difference(per_head.columns)
    if missing:
        raise ValueError(f"Missing score columns: {sorted(missing)}")
    records = []
    for (model, dataset), group in per_head.groupby(["model", "dataset"], sort=False):
        if group["risk"].duplicated().any():
            raise ValueError("Summarize one run at a time; duplicate risk rows would change head weighting.")
        covered = group.loc[group["n_applicable"].gt(0), "risk"]
        record = {
            "model": model, "dataset": dataset,
            "n_heads_assessed": int(covered.nunique()),
            "n_applicable_total": int(group["n_applicable"].sum()),
        }
        for column in SCORE_COLUMNS:
            valid = pd.to_numeric(group[column], errors="coerce").replace([np.inf, -np.inf], np.nan)
            record[column] = float(valid.mean()) if valid.notna().any() else np.nan
            record[f"n_heads_{column}"] = int(valid.notna().sum())
        expected = set(DISEASE_KEYS)
        complete = set(covered) == expected and record["n_heads_macro_f1"] == len(DISEASE_KEYS)
        if not complete:
            record["macro_f1"] = np.nan
        record["eligible_for_selection"] = complete
        for column in ("train_seconds", "inference_ms_per_row"):
            record[column] = float(group[column].mean()) if column in group else np.nan
        for column in ("missed_warnings", "false_warnings", "false_high_alerts", "n_errors"):
            record[column] = int(group[column].sum()) if column in group else 0
        records.append(record)
    return pd.DataFrame(records)


def select_candidate(
    summary: pd.DataFrame,
    *,
    validation_dataset: str = "validation",
    f1_tolerance: float = .005,
    recall_tolerance: float = 1e-9,
) -> str:
    """Select solely from validation: Macro-F1, warning recall, latency, name.

    Scores within ``f1_tolerance`` of the best Macro-F1 are treated as practically
    tied. Test and stress-test rows are excluded even if they have better scores.
    Passing test-only results is an error, not a fallback selection mechanism.
    """
    if f1_tolerance < 0 or recall_tolerance < 0:
        raise ValueError("Selection tolerances must be non-negative.")
    required = {"model", "dataset", "macro_f1", "recall_risk", "n_heads_assessed"}
    if missing := required.difference(summary.columns):
        raise ValueError(f"Missing selection columns: {sorted(missing)}")
    candidates = summary.loc[summary["dataset"].eq(validation_dataset)].copy()
    if candidates["model"].duplicated().any():
        raise ValueError("Validation must have exactly one summary row per candidate.")
    candidates = candidates.loc[
        candidates["n_heads_assessed"].eq(len(DISEASE_KEYS)) &
        pd.to_numeric(candidates["macro_f1"], errors="coerce").between(0.0, 1.0)
    ]
    if "eligible_for_selection" in candidates:
        candidates = candidates.loc[candidates["eligible_for_selection"].eq(True)]
    if candidates.empty:
        raise ValueError("No eligible model has a complete four-head validation evaluation.")
    best = float(candidates["macro_f1"].max())
    candidates = candidates.loc[candidates["macro_f1"].ge(best - f1_tolerance - 1e-12)]
    recall = pd.to_numeric(candidates["recall_risk"], errors="coerce")
    recall = recall.where(np.isfinite(recall) & recall.between(0.0, 1.0))
    if np.isfinite(recall).any():
        candidates = candidates.loc[recall.ge(float(recall.max()) - recall_tolerance)]
    if "inference_ms_per_row" in candidates:
        latency = pd.to_numeric(candidates["inference_ms_per_row"], errors="coerce")
        latency = latency.where(np.isfinite(latency) & latency.ge(0), np.inf)
        candidates = candidates.assign(_latency=latency).sort_values(["_latency", "model"], kind="stable")
    else:
        candidates = candidates.sort_values("model", kind="stable")
    return str(candidates.iloc[0]["model"])


def confusion_matrices(predictor: Any, frame: pd.DataFrame) -> dict[str, np.ndarray]:
    """Fixed 0/1/2 matrices using exactly the primary evaluation's masks."""
    probabilities = _validate_probabilities(predictor.probabilities(frame), len(frame))
    guesses = probabilities.argmax(axis=-1)
    result = {}
    for index, key in enumerate(DISEASE_KEYS):
        mask, truth = _assessed(frame, key)
        result[key] = confusion_matrix(truth, guesses[mask, index], labels=[0, 1, 2])
    return result
