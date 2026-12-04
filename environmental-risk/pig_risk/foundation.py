"""Local TabICLv2 candidate, using the same rows and preprocessing as rivals.

For in-context learning, a fitted model consists of frozen pretrained weights
plus its labelled training context. We persist numeric context arrays and one
shared checkpoint, then rebuild the representation cache once during loading.
This avoids serializing four copies of the network or absolute machine paths.
"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

import numpy as np
import pandas as pd

from .model import FEATURES, Predictor, _targets, encode, fit_encoder
from .rules import DISEASE_KEYS, RULE_VERSION


CHECKPOINT_VERSION = "tabicl-classifier-v2-20260212.ckpt"
DEFAULT_CHECKPOINT = Path(__file__).resolve().parents[1] / "artifacts/checkpoints/tabicl-v2.ckpt"
FOUNDATION_CONFIG = {
    "n_estimators": 2, "device": "cpu", "n_jobs": 2,
    "kv_cache": "repr", "use_amp": False, "use_fa3": False,
    "allow_auto_download": False, "checkpoint_version": CHECKPOINT_VERSION,
}


def _classifier_class():
    try:
        from tabicl import TabICLClassifier
    except ImportError as exc:
        raise ImportError("Cài tabicl trong requirements.txt để chạy TabICLv2.") from exc
    return TabICLClassifier


class _ConstantHead:
    def __init__(self, value: int):
        self.classes_ = np.array([value], dtype=np.int64)

    def predict_proba(self, values):
        return np.ones((len(values), 1), dtype=np.float64)


def _fit_head(values, target, checkpoint, seed):
    classes = np.unique(target)
    if len(classes) == 0:
        return None
    if len(classes) == 1:
        return _ConstantHead(int(classes[0]))
    estimator = _classifier_class()(
        **FOUNDATION_CONFIG, model_path=str(checkpoint), random_state=seed,
    )
    estimator.fit(values, target)
    return estimator


class FoundationPredictor(Predictor):
    def __init__(self, heads, encoder, metadata, contexts, checkpoint_path):
        # The base .predict() implements the shared context/abstention contract;
        # its .probabilities() is replaced by the ICL backend below.
        self.network = None
        self.heads = heads
        self.encoder = encoder
        self.metadata = metadata
        self.contexts = contexts
        self.checkpoint_path = Path(checkpoint_path).resolve()

    def probabilities(self, frame: pd.DataFrame) -> np.ndarray:
        values = encode(frame, self.encoder).numpy()
        result = np.zeros((len(frame), len(DISEASE_KEYS), 3), dtype=np.float64)
        if not len(frame):
            return result
        for index, head in enumerate(self.heads):
            if head is None:
                result[:, index, :] = 1.0 / 3.0
                continue
            probabilities = np.asarray(head.predict_proba(values), dtype=np.float64)
            result[:, index, np.asarray(head.classes_, dtype=int)] = probabilities
        if not np.isfinite(result).all() or (result < 0).any():
            raise ValueError("TabICLv2 trả điểm không hợp lệ.")
        return result / result.sum(axis=-1, keepdims=True)

    def save(self, path: str | Path) -> None:
        path = Path(path)
        if path.suffix.lower() != ".json":
            raise ValueError("Manifest TabICLv2 cần đuôi .json.")
        path.parent.mkdir(parents=True, exist_ok=True)
        context_dir = path.parent / f"{path.stem}_context"
        context_dir.mkdir(exist_ok=True)
        heads = []
        for key, context in zip(DISEASE_KEYS, self.contexts):
            values, targets = context
            target_path = context_dir / f"{key}.npz"
            np.savez_compressed(target_path, values=values, targets=targets)
            heads.append(target_path.relative_to(path.parent).as_posix())
        manifest = {
            "format": "tabicl_v2", "rule_version": RULE_VERSION,
            "features": list(FEATURES), "diseases": list(DISEASE_KEYS),
            "encoder": self.encoder, "metadata": self.metadata,
            "config": FOUNDATION_CONFIG, "heads": heads,
            "checkpoint": os.path.relpath(self.checkpoint_path, path.parent.resolve()),
            "persistence_note": "Frozen pretrained checkpoint + numeric labelled context; cache rebuilt at startup.",
        }
        path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")


def train_foundation(train: pd.DataFrame, validation: pd.DataFrame, *, seed: int = 42,
                     checkpoint_path: str | Path | None = None):
    """Condition a frozen TabICLv2 on train; validation is not used to fit it."""
    if train.empty:
        raise ValueError("TabICLv2 cần dữ liệu train.")
    checkpoint = Path(checkpoint_path or DEFAULT_CHECKPOINT).resolve()
    if not checkpoint.is_file():
        raise FileNotFoundError(f"Chưa có checkpoint TabICLv2 tại {checkpoint}; tải checkpoint trước khi chạy.")
    started = time.perf_counter()
    encoder = fit_encoder(train)
    values, target = encode(train, encoder).numpy(), _targets(train).numpy()
    contexts, heads, untrained = [], [], []
    for index, key in enumerate(DISEASE_KEYS):
        known = target[:, index] >= 0
        head_values = values[known].copy()
        head_targets = target[known, index].copy()
        contexts.append((head_values, head_targets))
        if not known.any():
            untrained.append(key)
        heads.append(_fit_head(head_values, head_targets, checkpoint, seed + index))
    metadata = {
        "model_name": "TabICLv2", "algorithm": "tabicl_v2",
        "model_version": "tabiclv2-environmental-risk-v3", "rule_version": RULE_VERSION,
        "seed": seed, "training_seconds": round(time.perf_counter() - started, 6),
        "n_training_rows": len(train), "n_validation_rows": len(validation),
        "head_training_rows": {key: len(context[1]) for key, context in zip(DISEASE_KEYS, contexts)},
        "untrained_heads": untrained, "checkpoint_version": CHECKPOINT_VERSION,
        "fit_kind": "frozen_pretrained_in_context_learning_with_representation_cache",
        "startup_note": "Loading restores training context and rebuilds the representation cache once; no gradient training.",
        "label_source": "environmental_rule_with_assumed_context", "clinical_ground_truth_rows": 0,
        "training_ranges": {name: [float(train[name].min()), float(train[name].max())]
                            for name in FEATURES if train[name].notna().any()},
    }
    return FoundationPredictor(heads, encoder, metadata, contexts, checkpoint), pd.DataFrame()


def load_foundation(path: str | Path) -> FoundationPredictor:
    path = Path(path).resolve()
    manifest = json.loads(path.read_text())
    if manifest.get("format") != "tabicl_v2":
        raise ValueError("Định dạng manifest TabICLv2 không đúng.")
    if manifest["rule_version"] != RULE_VERSION:
        raise ValueError("Rule đã thay đổi; chạy lại notebook trước khi nạp model.")
    if manifest["features"] != list(FEATURES) or manifest["diseases"] != list(DISEASE_KEYS):
        raise ValueError("Schema TabICLv2 không tương thích.")
    if manifest["config"] != FOUNDATION_CONFIG:
        raise ValueError("Cấu hình TabICLv2 đã đổi; hãy chạy lại notebook.")
    if len(manifest["heads"]) != len(DISEASE_KEYS):
        raise ValueError("Manifest phải chứa đủ bốn đầu ra.")
    checkpoint = (path.parent / manifest["checkpoint"]).resolve()
    if not checkpoint.is_file():
        raise FileNotFoundError(f"Thiếu checkpoint dùng chung: {checkpoint}")
    started = time.perf_counter()
    heads, contexts = [], []
    seed = manifest["metadata"]["seed"]
    for index, file_name in enumerate(manifest["heads"]):
        with np.load(path.parent / file_name, allow_pickle=False) as data:
            values, targets = data["values"].copy(), data["targets"].copy()
        if values.ndim != 2 or values.shape[1] != 2 * len(FEATURES) or len(values) != len(targets):
            raise ValueError("Shape dữ liệu bối cảnh TabICLv2 không hợp lệ.")
        if targets.ndim != 1 or not np.isin(targets, [0, 1, 2]).all():
            raise ValueError("Nhãn bối cảnh TabICLv2 không hợp lệ.")
        contexts.append((values, targets))
        heads.append(_fit_head(values, targets, checkpoint, seed + index))
    metadata = dict(manifest["metadata"])
    metadata["startup_seconds"] = round(time.perf_counter() - started, 6)
    return FoundationPredictor(heads, manifest["encoder"], metadata, contexts, checkpoint)
