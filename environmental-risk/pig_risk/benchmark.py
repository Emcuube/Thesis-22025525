"""Fit candidates, choose on validation, and only then report test results."""
from __future__ import annotations

import json
from pathlib import Path
import time

import numpy as np
import pandas as pd

from .model import Predictor, train_model
from .candidates import CLASSICAL_NAMES, train_classical
from .evaluation import evaluate_probabilities, summarize_scores, select_candidate
from .rules import DISEASE_KEYS, RULE_VERSION


CANDIDATE_NAMES = [*CLASSICAL_NAMES, "TabM", "FT-Transformer", "TabICLv2", "CatBoost + TabM"]
VALIDATION_WEIGHTS = {"validation_measured_context": .7, "validation_synthetic": .3}


def slug(name):
    return name.lower().replace(" + ", "_").replace(" ", "_").replace("-", "_")


class SoftVotingPredictor(Predictor):
    """Fixed equal-probability combination; no weights fitted on evaluation data."""
    def __init__(self, components, metadata=None):
        if len(components) != 2:
            raise ValueError("The hybrid expects two fitted components.")
        self.components = components
        defaults = {**components[0].metadata, "model_name": "CatBoost + TabM",
                    "model_version": "catboost-tabm-equal-voting-v3", "algorithm": "soft_voting",
                    "training_seconds": sum(p.metadata.get("training_seconds", 0.) for p in components),
                    "component_models": [p.metadata.get("model_name") for p in components],
                    "untrained_heads": sorted(set().union(*(p.metadata.get("untrained_heads", []) for p in components)))}
        super().__init__(None, components[0].encoder, metadata or defaults)

    def probabilities(self, frame):
        return np.mean([p.probabilities(frame) for p in self.components], axis=0)

    def save(self, path, component_paths):
        import os
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"format": "soft_voting", "metadata": self.metadata,
                                    "components": [os.path.relpath(p, path.parent) for p in component_paths]},
                                   ensure_ascii=False, indent=2) + "\n")


def _single_request_ms(predictor, sample, repeats=5):
    sample = sample.iloc[:1]
    predictor.probabilities(sample)  # Warm caches before timing.
    durations = []
    for _ in range(repeats):
        started = time.perf_counter()
        predictor.probabilities(sample)
        durations.append((time.perf_counter() - started) * 1000)
    return float(np.median(durations))


def _score_sets(predictor, model_name, datasets):
    pieces, cached_probabilities = [], {}
    for dataset, frame in datasets.items():
        started = time.perf_counter()
        values = predictor.probabilities(frame)
        elapsed = time.perf_counter() - started
        cached_probabilities[dataset] = values
        pieces.append(evaluate_probabilities(values, frame, model_name=model_name, dataset_name=dataset,
            train_seconds=predictor.metadata.get("training_seconds", np.nan),
            inference_ms_per_row=elapsed * 1000 / len(frame)))
    return pd.concat(pieces, ignore_index=True), cached_probabilities


def validation_ranking(summary, api_latencies):
    """Predeclared 70/30 utility score, with no test input accepted."""
    rows = []
    for name, group in summary.groupby("model", sort=False):
        by_dataset = group.set_index("dataset")
        if not set(VALIDATION_WEIGHTS).issubset(by_dataset.index):
            raise ValueError("Each candidate needs both validation evaluations.")
        observed = by_dataset.loc["validation_measured_context"]
        simulated = by_dataset.loc["validation_synthetic"]
        combined = sum(weight * float(by_dataset.loc[dataset, "macro_f1"])
                       for dataset, weight in VALIDATION_WEIGHTS.items())
        recall = sum(weight * float(by_dataset.loc[dataset, "recall_risk"])
                     for dataset, weight in VALIDATION_WEIGHTS.items())
        rows.append({"model": name, "dataset": "validation", "macro_f1": combined,
                     "selection_score": combined, "recall_risk": recall,
                     "validation_measured_f1": observed["macro_f1"],
                     "validation_synthetic_f1": simulated["macro_f1"],
                     "n_heads_assessed": min(int(observed["n_heads_assessed"]), int(simulated["n_heads_assessed"])),
                     "eligible_for_selection": bool(observed["eligible_for_selection"] and simulated["eligible_for_selection"]),
                     "api_latency_ms": api_latencies[name],
                     "inference_ms_per_row": api_latencies[name],  # Selector tie-break: one warm request.
                     "train_seconds": observed["train_seconds"]})
    return pd.DataFrame(rows)


def run_comparison(train, measured_validation, synthetic_validation, artifacts, *, seed=42, epochs=160, patience=20):
    """Train and select; the signature intentionally has no test argument."""
    artifacts = Path(artifacts)
    stopping_validation = pd.concat([measured_validation, synthetic_validation], ignore_index=True)
    validation_sets = {"validation_measured_context": measured_validation,
                       "validation_synthetic": synthetic_validation}
    models, paths, histories, per_head, api_latencies = {}, {}, {}, [], {}
    for index, name in enumerate(CANDIDATE_NAMES, start=1):
        print(f"[{index}/{len(CANDIDATE_NAMES)}] Fit {name}", flush=True)
        directory = artifacts / "candidates" / slug(name)
        directory.mkdir(parents=True, exist_ok=True)
        if name in CLASSICAL_NAMES:
            predictor, history = train_classical(name, train, stopping_validation, seed=seed)
            path = directory / "model.joblib"
        elif name in ("TabM", "FT-Transformer"):
            predictor, history = train_model(train, stopping_validation, seed=seed, epochs=epochs,
                patience=patience, architecture="tabm" if name == "TabM" else "ft_transformer", progress=True)
            path = directory / "model.pt"
        elif name == "TabICLv2":
            from .foundation import train_foundation
            predictor, history = train_foundation(train, stopping_validation, seed=seed)
            path = directory / "model.json"
        else:
            predictor = SoftVotingPredictor([models["CatBoost"], models["TabM"]])
            history = pd.DataFrame()
            path = directory / "model.json"
        predictor.metadata.update({"selection_uses_test": False, "validation_weights": VALIDATION_WEIGHTS,
                                   "n_training_rows": len(train), "rule_version": RULE_VERSION})
        if name == "CatBoost + TabM":
            predictor.save(path, [paths["CatBoost"], paths["TabM"]])
        else:
            predictor.save(path)
        models[name], paths[name], histories[name] = predictor, path, history
        if not history.empty:
            history.to_csv(directory / "history.csv", index=False)
        scores, _ = _score_sets(predictor, name, validation_sets)
        per_head.append(scores)
        api_latencies[name] = _single_request_ms(predictor, measured_validation)
        print(f"    validation scored; warm request {api_latencies[name]:.2f} ms", flush=True)

    validation_detail = pd.concat(per_head, ignore_index=True)
    validation_summary = summarize_scores(validation_detail)
    ranking = validation_ranking(validation_summary, api_latencies)
    selected = select_candidate(ranking)
    ranking["selected"] = ranking["model"].eq(selected)
    ranking = ranking.sort_values("selection_score", ascending=False, kind="stable").reset_index(drop=True)
    validation_detail.to_csv(artifacts / "validation_metrics_per_risk.csv", index=False)
    validation_summary.to_csv(artifacts / "validation_metrics.csv", index=False)
    ranking.to_csv(artifacts / "model_selection.csv", index=False)
    manifest = {"format": "selected_model", "model_name": selected,
                "artifact": paths[selected].relative_to(artifacts).as_posix(),
                "rule_version": RULE_VERSION, "selected_before_test": True,
                "selection": {"weights": VALIDATION_WEIGHTS, "metric": "mean Macro-F1 across 4 risks",
                              "tie_f1_tolerance": .005, "tie_breakers": ["warning_recall", "warm_request_latency", "model_name"]}}
    (artifacts / "selected_model.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    print(f"Selected BEFORE test: {selected}", flush=True)
    return {"models": models, "paths": paths, "histories": histories, "selected": selected,
            "ranking": ranking, "validation_detail": validation_detail, "validation_summary": validation_summary,
            "api_latencies": api_latencies}


def report_test_results(bundle, measured_test, boundary_test, artifacts):
    """Report every candidate after selection; never update the selected manifest."""
    from sklearn.metrics import confusion_matrix
    artifacts = Path(artifacts)
    before = (artifacts / "selected_model.json").read_bytes()
    records, matrices = [], {}
    datasets = {"test_measured_context": measured_test, "test_synthetic_boundary": boundary_test}
    for name, predictor in bundle["models"].items():
        print(f"Report test: {name}", flush=True)
        scores, probabilities = _score_sets(predictor, name, datasets)
        records.append(scores)
        matrices[name] = {}
        for dataset, frame in datasets.items():
            guessed = probabilities[dataset].argmax(axis=-1)
            matrices[name][dataset] = {}
            for index, key in enumerate(DISEASE_KEYS):
                mask = frame[f"risk_{key}_status"].eq("assessed") & frame[f"risk_{key}_level"].notna()
                truth = frame.loc[mask, f"risk_{key}_level"].to_numpy(dtype=int)
                matrices[name][dataset][key] = confusion_matrix(truth, guessed[mask, index], labels=[0, 1, 2]).tolist()
    details = pd.concat(records, ignore_index=True)
    summary = summarize_scores(details)
    summary["api_latency_ms"] = summary["model"].map(bundle["api_latencies"])
    summary["selected"] = summary["model"].eq(bundle["selected"])
    details.to_csv(artifacts / "metrics_per_risk.csv", index=False)
    summary.to_csv(artifacts / "model_comparison.csv", index=False)
    # Preserve the familiar metrics filename, now with every candidate.
    details.to_csv(artifacts / "metrics.csv", index=False)
    (artifacts / "confusion_matrices.json").write_text(json.dumps(matrices, ensure_ascii=False, indent=2) + "\n")
    assert before == (artifacts / "selected_model.json").read_bytes()
    return details, summary, matrices
