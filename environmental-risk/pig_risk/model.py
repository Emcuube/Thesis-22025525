"""Shared probability/serving contract and loader for all compared candidates.

Outputs estimate agreement with environmental rules, not disease incidence.
Neural checkpoints use weights_only=True. Classical bundles and foundation
conditioning contexts are loaded through their respective artifact backends.
"""

from __future__ import annotations

import copy
import json
import time
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import torch
from tabm import TabM

from .rules import DISEASE_KEYS, LABEL_NAMES, LEVEL_NAMES, RULE_VERSION, evaluate_rules


FEATURES = (
    "temperature_c", "humidity_pct", "co2_ppm", "age_days",
    "weight_kg", "floor_wet", "adverse_hours",
)
CONTEXT = FEATURES[3:]
TARGET_COLUMNS = tuple(f"risk_{key}_level" for key in DISEASE_KEYS)
MODEL_VERSION = "tabm-environmental-risk-v2"
NETWORK_CONFIG = {"n_blocks": 2, "d_block": 64, "dropout": 0.1, "k": 8}
FT_CONFIG = {"d_token": 32, "n_heads": 4, "n_blocks": 2, "dropout": 0.1}


class FTTransformer(torch.nn.Module):
    """Numerical feature tokenization + CLS Transformer; a project adaptation."""
    k = 1

    def __init__(self, d_token=32, n_heads=4, n_blocks=2, dropout=0.1):
        super().__init__()
        self.token_weight = torch.nn.Parameter(torch.randn(2 * len(FEATURES), d_token) * .02)
        self.token_bias = torch.nn.Parameter(torch.zeros(2 * len(FEATURES), d_token))
        self.cls = torch.nn.Parameter(torch.randn(1, 1, d_token) * .02)
        layer = torch.nn.TransformerEncoderLayer(d_token, n_heads, dim_feedforward=2 * d_token,
                                                dropout=dropout, activation="gelu", batch_first=True,
                                                norm_first=True)
        self.transformer = torch.nn.TransformerEncoder(layer, n_blocks, enable_nested_tensor=False)
        self.head = torch.nn.Sequential(torch.nn.LayerNorm(d_token), torch.nn.Linear(d_token, 12))

    def forward(self, values):
        tokens = values[:, :, None] * self.token_weight[None, :, :] + self.token_bias[None, :, :]
        tokens = torch.cat([self.cls.expand(len(values), -1, -1), tokens], dim=1)
        return self.head(self.transformer(tokens)[:, 0])[:, None, :]


def feature_array(frame: pd.DataFrame) -> np.ndarray:
    """Fixed input order; unknown context stays NaN until train-only encoding."""
    return frame.reindex(columns=FEATURES).apply(pd.to_numeric, errors="coerce").to_numpy(
        dtype=np.float32, na_value=np.nan
    )


def fit_encoder(frame: pd.DataFrame) -> dict[str, list[float]]:
    values = feature_array(frame)
    median = np.nanmedian(values, axis=0)
    median = np.where(np.isfinite(median), median, 0.0)
    filled = np.where(np.isnan(values), median, values)
    scale = filled.std(axis=0)
    scale[scale < 1e-6] = 1.0
    return {"median": median.tolist(), "mean": filled.mean(axis=0).tolist(), "scale": scale.tolist()}


def encode(frame: pd.DataFrame, encoder: dict) -> torch.Tensor:
    values = feature_array(frame)
    missing = np.isnan(values)
    filled = np.where(missing, np.asarray(encoder["median"]), values)
    normalized = (filled - np.asarray(encoder["mean"])) / np.asarray(encoder["scale"])
    # Explicit flags prevent an imputed value from masquerading as observed.
    return torch.from_numpy(np.column_stack([normalized, missing.astype(float)]).astype(np.float32))


def build_network(config: dict | None = None, architecture: str = "tabm") -> torch.nn.Module:
    if architecture == "ft_transformer":
        return FTTransformer(**(config or FT_CONFIG))
    if architecture != "tabm":
        raise ValueError(f"Unknown neural architecture: {architecture}")
    return TabM.make(n_num_features=2 * len(FEATURES), d_out=3 * len(DISEASE_KEYS),
                     **(config or NETWORK_CONFIG))


@torch.inference_mode()
def predict_probabilities(network: TabM, encoded: torch.Tensor, batch_size: int = 1024) -> np.ndarray:
    network.eval()
    chunks = []
    for batch in encoded.split(batch_size):
        logits = network(batch).reshape(len(batch), network.k, len(DISEASE_KEYS), 3)
        # TabM trains each member separately and averages probabilities at inference.
        chunks.append(logits.softmax(dim=-1).mean(dim=1).cpu().numpy())
    return np.concatenate(chunks) if chunks else np.empty((0, len(DISEASE_KEYS), 3))


def _targets(frame: pd.DataFrame) -> torch.Tensor:
    targets = frame[list(TARGET_COLUMNS)].to_numpy(dtype=np.float64, na_value=np.nan)
    targets = np.where(np.isnan(targets), -1, targets).astype(np.int64)
    for index, key in enumerate(DISEASE_KEYS):
        status_column = f"risk_{key}_status"
        if status_column in frame:
            # Out-of-profile is not an observed low-risk target. Applicability
            # is handled explicitly at inference, not learned as extra zeros.
            uncertain = ~frame[status_column].eq("assessed")
            targets[uncertain.to_numpy(), index] = -1
    return torch.from_numpy(targets)


def _masked_loss(logits: torch.Tensor, target: torch.Tensor, class_weights: torch.Tensor) -> torch.Tensor:
    expanded = target[:, None, :].expand(-1, logits.shape[1], -1)
    known = expanded >= 0
    flat_target = expanded.clamp(min=0)
    loss = torch.nn.functional.cross_entropy(
        logits.reshape(-1, 3), flat_target.reshape(-1), reduction="none"
    ).reshape_as(expanded)
    head_index = torch.arange(len(DISEASE_KEYS))[None, None, :].expand_as(expanded)
    weights = class_weights[head_index, flat_target] * known
    return (loss * weights).sum() / weights.sum().clamp(min=1.0)


def train_model(train: pd.DataFrame, validation: pd.DataFrame, *, seed: int = 42,
                epochs: int = 160, patience: int = 20, batch_size: int = 256,
                progress: bool = True, architecture: str = "tabm") -> tuple["Predictor", pd.DataFrame]:
    """Fit preprocessing on train; early stopping uses validation, never test."""
    if train.empty or validation.empty:
        raise ValueError("Train và validation phải có dữ liệu riêng.")
    torch.manual_seed(seed)
    torch.set_num_threads(min(4, torch.get_num_threads()))
    encoder = fit_encoder(train)
    x_train, x_val = encode(train, encoder), encode(validation, encoder)
    y_train, y_val = _targets(train), _targets(validation)
    if not (y_train >= 0).any() or not (y_val >= 0).any():
        raise ValueError("Không có nhãn theo rule đủ thông tin để huấn luyện/validation.")
    class_weights = torch.ones((len(DISEASE_KEYS), 3))
    for index in range(len(DISEASE_KEYS)):
        counts = torch.bincount(y_train[:, index][y_train[:, index] >= 0], minlength=3).float()
        if counts.sum() == 0:
            continue  # An entirely unobserved head is masked; its weights stay finite.
        weights = (counts.sum() / counts.clamp(min=1)).sqrt()
        class_weights[index] = weights / weights.mean()
    network = build_network(architecture=architecture)
    optimizer = torch.optim.AdamW(network.parameters(), lr=0.002, weight_decay=0.0003)
    best_state, best_loss, best_epoch, stale = None, float("inf"), 0, 0
    history, started = [], time.perf_counter()
    order_rng = torch.Generator().manual_seed(seed)
    for epoch in range(1, epochs + 1):
        network.train()
        losses = []
        for indices in torch.randperm(len(train), generator=order_rng).split(batch_size):
            optimizer.zero_grad(set_to_none=True)
            logits = network(x_train[indices]).reshape(len(indices), network.k, len(DISEASE_KEYS), 3)
            loss = _masked_loss(logits, y_train[indices], class_weights)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(network.parameters(), 1.0)
            optimizer.step()
            losses.append(float(loss.detach()))
        probabilities = predict_probabilities(network, x_val)
        valid_target = y_val.numpy()
        known = valid_target >= 0
        picked = np.take_along_axis(probabilities, valid_target.clip(min=0)[..., None], axis=-1)[..., 0]
        val_loss = float(-np.log(picked[known].clip(1e-8, 1)).mean())
        history.append({"epoch": epoch, "train_loss": float(np.mean(losses)), "validation_loss": val_loss})
        if val_loss < best_loss - 1e-5:
            best_state, best_loss, best_epoch, stale = copy.deepcopy(network.state_dict()), val_loss, epoch, 0
        else:
            stale += 1
        if progress and (epoch == 1 or epoch % 20 == 0):
            print(f"Epoch {epoch:3d}: train loss={history[-1]['train_loss']:.4f}; validation loss={val_loss:.4f}", flush=True)
        if stale >= patience:
            break
    network.load_state_dict(best_state)
    metadata = {
        "model_version": f"{architecture}-environmental-risk-v3", "rule_version": RULE_VERSION, "seed": seed,
        "model_name": "TabM" if architecture == "tabm" else "FT-Transformer",
        "architecture": architecture,
        "network_config": NETWORK_CONFIG if architecture == "tabm" else FT_CONFIG,
        "best_epoch": best_epoch, "epochs_run": len(history), "validation_loss": best_loss,
        "training_seconds": round(time.perf_counter() - started, 3), "n_training_rows": len(train),
        "n_validation_rows": len(validation), "label_source": "environmental_rule_with_assumed_context",
        "clinical_ground_truth_rows": 0, "class_weights": class_weights.tolist(),
        "untrained_heads": [key for index, key in enumerate(DISEASE_KEYS) if not (y_train[:, index] >= 0).any()],
        "training_ranges": {name: [float(train[name].min()), float(train[name].max())]
                            for name in FEATURES if train[name].notna().any()},
    }
    return Predictor(network, encoder, metadata), pd.DataFrame(history)


class Predictor:
    def __init__(self, network: torch.nn.Module | None, encoder: dict, metadata: dict):
        self.network, self.encoder, self.metadata = network.eval() if network is not None else None, encoder, metadata

    def probabilities(self, frame: pd.DataFrame) -> np.ndarray:
        return predict_probabilities(self.network, encode(frame, self.encoder))

    def predict(self, conditions: dict[str, Any]) -> dict[str, Any]:
        observed = {key: conditions.get(key) for key in FEATURES}
        reference = evaluate_rules(**observed)
        probabilities = self.probabilities(pd.DataFrame([observed]))[0]
        risks, alerts, missing = [], [], set()
        for index, key in enumerate(DISEASE_KEYS):
            context = reference["risks"][key]
            status = context["status"]
            # Insufficient context is an abstention, not a negative disease label.
            trained = key not in self.metadata.get("untrained_heads", [])
            usable = status == "assessed" and trained
            level = int(probabilities[index].argmax()) if usable else None
            scores = {str(k): round(float(v), 6) for k, v in enumerate(probabilities[index])} if usable else None
            item = {
                "key": key, "name": LABEL_NAMES[key], "level": level,
                "level_name": LEVEL_NAMES[level] if level is not None else (
                    "Ngoài phạm vi bối cảnh của rule" if status == "not_applicable" else "Chưa đủ thông tin"
                ),
                "context_status": status if trained else "model_head_not_trained", "model_scores": scores,
                "score_meaning": "Điểm khớp nhãn rule; chưa hiệu chuẩn thành xác suất mắc bệnh",
                "missing_fields": context["missing_fields"],
                "rule_reference": {"level": context["level"], "reasons": context["reasons"],
                                   "metric_fields": context["metric_fields"]},
                "model_rule_disagreement": bool(level != context["level"]) if usable else None,
            }
            risks.append(item)
            missing.update(item["missing_fields"])
            if level is not None and level > 0:
                alerts.append({"key": key, "name": LABEL_NAMES[key], "level": level})
        return {
            "prediction_kind": "environmental_risk", "clinical_diagnosis": False,
            "model_version": self.metadata["model_version"], "rule_version": RULE_VERSION,
            "model_name": self.metadata.get("model_name", "TabM"),
            "input": observed, "risks": risks, "alerts": alerts,
            "environment_warning": reference["environment_warning"], "missing_context": sorted(missing),
            "outside_training_range": [
                name for name, (low, high) in self.metadata.get("training_ranges", {}).items()
                if observed[name] is not None and not low <= float(observed[name]) <= high
            ],
            "assessment_complete": all(x["context_status"] in ("assessed", "not_applicable") for x in risks),
            "message": "Nguy cơ môi trường theo nhãn giả lập/rule; cần dữ liệu khám hoặc xét nghiệm để xác định bệnh.",
        }

    def save(self, path: str | Path) -> None:
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        torch.save({"state_dict": self.network.state_dict(), "encoder": self.encoder,
                    "metadata": self.metadata,
                    "architecture": self.metadata.get("architecture", "tabm"),
                    "network_config": self.metadata.get("network_config", NETWORK_CONFIG),
                    "features": list(FEATURES), "diseases": list(DISEASE_KEYS)}, path)
        path.with_suffix(".json").write_text(json.dumps(self.metadata, ensure_ascii=False, indent=2) + "\n")


def load_predictor(path: str | Path) -> Predictor:
    path = Path(path)
    if path.suffix == ".json":
        manifest = json.loads(path.read_text())
        kind = manifest.get("format")
        if kind == "selected_model":
            return load_predictor(path.parent / manifest["artifact"])
        if kind == "soft_voting":
            from .benchmark import SoftVotingPredictor
            return SoftVotingPredictor([load_predictor(path.parent / relative)
                                        for relative in manifest["components"]], manifest["metadata"])
        if kind == "tabicl_v2":
            from .foundation import load_foundation
            return load_foundation(path)
        raise ValueError("Định dạng manifest model không được hỗ trợ.")
    if path.suffix == ".joblib":
        import joblib
        from .candidates import ClassicalPredictor
        metadata_path = path.with_suffix(".json")
        if metadata_path.exists() and json.loads(metadata_path.read_text()).get("model_name") == "XGBoost":
            from .runtime import ensure_xgboost_runtime
            ensure_xgboost_runtime()
        return ClassicalPredictor.from_state(joblib.load(path))
    checkpoint = torch.load(path, map_location="cpu", weights_only=True)
    if checkpoint["metadata"]["rule_version"] != RULE_VERSION:
        raise ValueError("Rule đã thay đổi; hãy chạy lại notebook để huấn luyện model mới.")
    if checkpoint["features"] != list(FEATURES) or checkpoint["diseases"] != list(DISEASE_KEYS):
        raise ValueError("Schema của model không tương thích.")
    network = build_network(checkpoint["network_config"], checkpoint.get("architecture", "tabm"))
    network.load_state_dict(checkpoint["state_dict"])
    return Predictor(network, checkpoint["encoder"], checkpoint["metadata"])
