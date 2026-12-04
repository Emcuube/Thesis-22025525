"""Classical tabular candidates with the same input/output contract as TabM.

Each algorithm has four independently fitted risk heads. Only assessed labels
are used. The three probability columns always mean severity 0, 1, and 2,
including when a training head contains only a subset of these levels.
"""

from __future__ import annotations

import json
from pathlib import Path
import time
from typing import Any

import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import RandomForestClassifier
from sklearn.linear_model import LogisticRegression

from .model import FEATURES, Predictor, _targets, encode, fit_encoder
from .rules import DISEASE_KEYS, RULE_VERSION


CLASSICAL_NAMES = ("Logistic Regression", "Random Forest", "CatBoost", "XGBoost")


def _canonical_name(name: str) -> str:
    aliases = {candidate.lower().replace(" ", "").replace("_", ""): candidate
               for candidate in CLASSICAL_NAMES}
    normalized = name.lower().replace(" ", "").replace("_", "")
    if normalized not in aliases:
        raise ValueError(f"Unknown classical model {name!r}; choose {CLASSICAL_NAMES}.")
    return aliases[normalized]


def _make_estimator(name: str, n_classes: int, seed: int, *, use_validation: bool):
    if name == "Logistic Regression":
        return LogisticRegression(C=1.0, max_iter=3000, class_weight="balanced", random_state=seed)
    if name == "Random Forest":
        return RandomForestClassifier(n_estimators=250, max_depth=12, min_samples_leaf=1,
                                      class_weight="balanced", random_state=seed, n_jobs=2)
    if name == "CatBoost":
        from catboost import CatBoostClassifier

        return CatBoostClassifier(iterations=400, depth=6, learning_rate=.05,
                                 loss_function="MultiClass", auto_class_weights="Balanced",
                                 random_seed=seed, thread_count=2, allow_writing_files=False,
                                 verbose=False)
    from .runtime import ensure_xgboost_runtime

    ensure_xgboost_runtime()
    from xgboost import XGBClassifier

    arguments = dict(n_estimators=400, max_depth=4, learning_rate=.05, subsample=.9,
                     colsample_bytree=1.0, tree_method="hist", max_bin=128,
                     random_state=seed, n_jobs=2, verbosity=0)
    if n_classes == 2:
        arguments.update(objective="binary:logistic", eval_metric="logloss")
    else:
        arguments.update(objective="multi:softprob", num_class=n_classes, eval_metric="mlogloss")
    if use_validation:
        arguments["early_stopping_rounds"] = 40
    return XGBClassifier(**arguments)


class ClassicalPredictor(Predictor):
    """Bundle of four heads belonging to one candidate algorithm."""

    def __init__(self, heads: list[dict[str, Any]], encoder: dict, metadata: dict):
        super().__init__(network=None, encoder=encoder, metadata=metadata)
        self.heads = heads

    def probabilities(self, frame: pd.DataFrame) -> np.ndarray:
        result = np.zeros((len(frame), len(DISEASE_KEYS), 3), dtype=np.float64)
        if frame.empty:
            return result
        values = encode(frame, self.encoder).numpy()
        for index, head in enumerate(self.heads):
            levels = np.asarray(head["levels"], dtype=int)
            if len(levels) == 0:
                # Serving abstains for metadata.untrained_heads. The uniform
                # array remains a finite, normalized batch representation.
                result[:, index, :] = 1.0 / 3.0
            elif len(levels) == 1:
                result[:, index, levels[0]] = 1.0
            else:
                estimator = head["estimator"]
                probability = np.asarray(estimator.predict_proba(values))
                learned_classes = np.asarray(estimator.classes_, dtype=int)
                for column, encoded_class in enumerate(learned_classes):
                    result[:, index, levels[encoded_class]] = probability[:, column]
        # Different libraries may return floating point probabilities with a
        # tiny normalization error; preserve the same evaluation contract.
        return result / result.sum(axis=-1, keepdims=True)

    def export_state(self) -> dict:
        return {"format": "classical", "model_name": self.metadata["model_name"],
                "heads": self.heads, "encoder": self.encoder, "metadata": self.metadata,
                "features": list(FEATURES), "diseases": list(DISEASE_KEYS)}

    @classmethod
    def from_state(cls, state: dict) -> "ClassicalPredictor":
        if state.get("format") != "classical":
            raise ValueError("Checkpoint does not contain a classical predictor.")
        if state["metadata"]["rule_version"] != RULE_VERSION:
            raise ValueError("Rule đã thay đổi; hãy chạy lại notebook để huấn luyện model mới.")
        if state["features"] != list(FEATURES) or state["diseases"] != list(DISEASE_KEYS):
            raise ValueError("Schema của model không tương thích.")
        return cls(state["heads"], state["encoder"], state["metadata"])

    def save(self, path: str | Path) -> None:
        """Save a locally trained bundle; only load trusted project artifacts."""
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        joblib.dump(self.export_state(), path, compress=3)
        path.with_suffix(".json").write_text(json.dumps(self.metadata, ensure_ascii=False, indent=2) + "\n")


def train_classical(model_name: str, train: pd.DataFrame, validation: pd.DataFrame,
                    *, seed: int = 42) -> tuple[ClassicalPredictor, pd.DataFrame]:
    """Fit a fixed candidate, with boosting early stopping on validation only.

Validation rows never enter preprocessing or estimator fitting. In a head that
has no observed severity, no disease prediction is made by the serving layer.
"""
    name = _canonical_name(model_name)
    if train.empty:
        raise ValueError("Train phải có dữ liệu.")
    encoder = fit_encoder(train)
    x_train = encode(train, encoder).numpy()
    y_train = _targets(train).numpy()
    x_validation = encode(validation, encoder).numpy() if len(validation) else np.empty((0, 2 * len(FEATURES)))
    y_validation = _targets(validation).numpy() if len(validation) else np.empty((0, len(DISEASE_KEYS)), dtype=int)
    heads, iterations = [], {}
    started = time.perf_counter()
    for index, key in enumerate(DISEASE_KEYS):
        known = y_train[:, index] >= 0
        levels = np.unique(y_train[known, index])
        head = {"levels": levels.tolist(), "estimator": None}
        if len(levels) >= 2:
            encoded_target = np.searchsorted(levels, y_train[known, index])
            # A validation level unseen in this training head cannot be encoded
            # for fitting. It remains visible in the independent evaluation.
            validation_known = np.isin(y_validation[:, index], levels)
            has_validation = bool(validation_known.any())
            estimator = _make_estimator(name, len(levels), seed, use_validation=has_validation)
            fit_arguments = {}
            if has_validation and name in ("CatBoost", "XGBoost"):
                validation_target = np.searchsorted(levels, y_validation[validation_known, index])
                fit_arguments["eval_set"] = [(x_validation[validation_known], validation_target)]
                fit_arguments["verbose"] = False
                if name == "CatBoost":
                    fit_arguments.update(early_stopping_rounds=40, use_best_model=True)
            if name == "XGBoost":
                counts = np.bincount(encoded_target, minlength=len(levels))
                fit_arguments["sample_weight"] = len(encoded_target) / (len(levels) * counts[encoded_target])
            estimator.fit(x_train[known], encoded_target, **fit_arguments)
            head["estimator"] = estimator
            if name == "CatBoost":
                iterations[key] = int(estimator.tree_count_)
            elif name == "XGBoost":
                try:
                    iterations[key] = int(estimator.best_iteration) + 1
                except AttributeError:
                    iterations[key] = 400
        heads.append(head)
    if all(len(head["levels"]) == 0 for head in heads):
        raise ValueError("Không có nhãn đủ bối cảnh trong train.")
    metadata = {
        "model_name": name, "algorithm": name, "model_version": name.lower().replace(" ", "-") + "-risk-v3",
        "rule_version": RULE_VERSION, "seed": seed, "training_seconds": round(time.perf_counter() - started, 4),
        "n_training_rows": len(train), "n_validation_rows": len(validation),
        "label_source": "environmental_rule_with_assumed_context", "clinical_ground_truth_rows": 0,
        "observed_levels": {key: head["levels"] for key, head in zip(DISEASE_KEYS, heads)},
        "untrained_heads": [key for key, head in zip(DISEASE_KEYS, heads) if not head["levels"]],
        "effective_iterations": iterations,
        "training_ranges": {field: [float(train[field].min()), float(train[field].max())]
                            for field in FEATURES if train[field].notna().any()},
    }
    return ClassicalPredictor(heads, encoder, metadata), pd.DataFrame()
