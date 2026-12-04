"""Preserve real observations; label assumed contexts and simulations explicitly."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd

from .rules import DISEASE_KEYS, RULE_VERSION, evaluate_rules

ENV_FEATURES = ["temperature_c", "humidity_pct", "co2_ppm"]
CONTEXT_FEATURES = ["age_days", "weight_kg", "floor_wet", "adverse_hours"]
FEATURES = ENV_FEATURES + CONTEXT_FEATURES
TARGET_COLUMNS = [f"risk_{key}_level" for key in DISEASE_KEYS]
SENSOR_BOUNDS = {"temperature_c": (-10.0, 60.0), "humidity_pct": (0.0, 100.0), "co2_ppm": (250.0, 10000.0)}
DEFAULT_PROFILES = tuple(
    dict(profile_id=name, age_days=age, weight_kg=weight, floor_wet=False, adverse_hours=0.0)
    for name, age, weight in [
        ("piglet_week1", 3, 2), ("piglet_week2", 10, 5), ("piglet_week3", 18, 7),
        ("weaned", 28, 10), ("grower", 90, 40), ("finisher", 150, 80), ("sow", 400, 180),
    ]
)


def _native(value):
    if pd.isna(value):
        return None
    return value.item() if isinstance(value, np.generic) else value


def _group_id(values):
    encoded = json.dumps([round(float(x), 8) for x in values], separators=(",", ":"))
    return hashlib.sha256(encoded.encode()).hexdigest()[:20]


def _label_frame(frame):
    result = frame.copy()
    rows = []
    for record in result.to_dict("records"):
        if not all(pd.notna(record.get(c)) for c in ENV_FEATURES):
            item = {"environment_warning": pd.NA, "label_summary": "chua_du_du_lieu_cam_bien"}
            for key in DISEASE_KEYS:
                item.update({f"risk_{key}_level": None, f"risk_{key}_status": "insufficient_data",
                             f"risk_{key}_reasons": "[]", f"risk_{key}_missing_fields": json.dumps(ENV_FEATURES)})
        else:
            assessment = evaluate_rules(**{c: _native(record.get(c)) for c in FEATURES})
            item = {"environment_warning": assessment["environment_warning"]}
            assessed = []
            incomplete = False
            for key, risk in assessment["risks"].items():
                item.update({f"risk_{key}_level": risk["level"], f"risk_{key}_status": risk["status"],
                             f"risk_{key}_reasons": json.dumps(risk["reasons"], ensure_ascii=False),
                             f"risk_{key}_missing_fields": json.dumps(risk["missing_fields"], ensure_ascii=False)})
                incomplete |= risk["status"] in ("missing_context", "partial_context")
                if risk["level"] is not None and risk["level"] > 0:
                    assessed.append(key)
            item["label_summary"] = ";".join(assessed) if assessed else (
                "chua_du_thong_tin_boi_canh" if incomplete else "thap_theo_rule")
        rows.append(item)
    labels = pd.DataFrame(rows, index=result.index)
    for col in labels:
        result[col] = labels[col]
    for col in TARGET_COLUMNS:
        result[col] = pd.array(result[col], dtype="Int64")
    result["environment_warning"] = pd.array(result["environment_warning"], dtype="boolean")
    result["rule_version"] = RULE_VERSION
    result["label_source"] = "environment_rule_no_clinical_ground_truth"
    return result


def prepare_real(csv_path, device_context=None):
    """Return every original row plus cleaned readings and nullable rule labels.

    Context is populated only when explicitly supplied as {device: {field: value}}.
    The source CSV is never overwritten, filtered, or reordered.
    """
    path = Path(csv_path)
    raw = pd.read_csv(path)
    result = raw.copy()
    audit = {"source_sha256": hashlib.sha256(path.read_bytes()).hexdigest(), "raw_rows": len(raw),
             "sensor_invalid_values": {}, "sensor_missing_values": {}}
    for feature, prefix in zip(ENV_FEATURES, ("temp", "humi", "co2")):
        columns = [f"{prefix}_{i}" for i in (1, 2)]
        numbers = raw[columns].apply(pd.to_numeric, errors="coerce")
        lo, hi = SENSOR_BOUNDS[feature]
        invalid = numbers.notna() & ~(numbers.ge(lo) & numbers.le(hi))
        audit["sensor_invalid_values"][feature] = int(invalid.to_numpy().sum())
        audit["sensor_missing_values"][feature] = int(numbers.isna().to_numpy().sum())
        clean = numbers.mask(invalid)
        result[feature] = clean.mean(axis=1, skipna=True)
        result[f"{feature}_valid_sensor_count"] = clean.notna().sum(axis=1)
    for field in CONTEXT_FEATURES:
        result[field] = [dict((device_context or {}).get(device, {})).get(field) for device in raw["device"]]
    result["source"] = "real_sensor"
    result["assumed_context"] = False
    result["environment_group"] = [
        _group_id(values) if all(pd.notna(x) for x in values) else None
        for values in result[ENV_FEATURES].itertuples(index=False, name=None)
    ]
    result["parent_environment_group"] = result["environment_group"]
    result = _label_frame(result)
    audit.update(valid_environment_rows=int(result[ENV_FEATURES].notna().all(axis=1).sum()),
                 unique_environment_states=int(result["environment_group"].nunique()),
                 devices={str(k): int(v) for k, v in result["device"].value_counts().items()},
                 unknown_context_rows=int(result[CONTEXT_FEATURES].isna().all(axis=1).sum()))
    return result, audit


def split_real_groups(real_df, seed=42):
    """Split 60/20/20 by environmental state, shared across all assumed contexts."""
    groups = sorted(real_df["environment_group"].dropna().unique())
    if len(groups) < 5:
        raise ValueError("Cần ít nhất 5 trạng thái môi trường để chia train/validation/test.")
    rng = np.random.default_rng(seed)
    groups = np.asarray(groups, dtype=object)[rng.permutation(len(groups))]
    n_test = max(1, int(np.ceil(len(groups) * .2)))
    n_val = max(1, int(np.ceil(len(groups) * .2)))
    return {str(group): ("test" if i < n_test else "validation" if i < n_test + n_val else "train")
            for i, group in enumerate(groups)}


def contextualize(real_df, profiles=DEFAULT_PROFILES, unique_states=True):
    """Cross real environments with disclosed hypothetical animal profiles.

    These rows contain measured environmental readings but assumed demographics,
    floor condition and exposure duration. They are not clinical observations.
    """
    valid = real_df.copy()
    if unique_states:
        valid = valid.loc[valid[ENV_FEATURES].notna().all(axis=1)]
        valid = valid.drop_duplicates("environment_group")
    samples = []
    for profile in profiles:
        sample = valid.copy()
        for key, value in profile.items():
            sample[key] = value
        sample["source"] = "real_environment_assumed_context"
        sample["assumed_context"] = True
        sample["parent_environment_group"] = sample["environment_group"]
        samples.append(sample)
    if not samples:
        raise ValueError("Danh sách bối cảnh giả định không được rỗng.")
    return _label_frame(pd.concat(samples, ignore_index=True))


def add_missing_context_examples(train_df, fraction=.15, seed=43):
    """Add disclosed training copies with omitted context, masking unknown targets.

    The original rows remain unchanged. A missing or partially assessable target
    stays nullable, so the model loss can ignore it instead of learning false zeroes.
    """
    if not 0 <= fraction <= 1:
        raise ValueError("fraction phải thuộc [0, 1].")
    if "split" in train_df and not train_df["split"].eq("train").all():
        raise ValueError("Chỉ tạo ví dụ thiếu bối cảnh từ tập train.")
    if train_df.empty or fraction == 0:
        return train_df.copy()
    rng = np.random.default_rng(seed)
    count = max(1, int(np.ceil(len(train_df) * fraction)))
    extra = train_df.iloc[rng.choice(len(train_df), size=count, replace=False)].copy().reset_index(drop=True)
    for field in CONTEXT_FEATURES:
        extra[field] = extra[field].astype(object)
    for i in extra.index:
        for field in rng.choice(CONTEXT_FEATURES, size=int(rng.integers(1, 3)), replace=False):
            extra.at[i, field] = None
    extra["source"] = extra["source"].astype(str) + "_missing_context"
    extra = _label_frame(extra)
    for key in DISEASE_KEYS:
        unknown = extra[f"risk_{key}_status"].isin(["missing_context", "partial_context"])
        extra.loc[unknown, f"risk_{key}_level"] = pd.NA
    return pd.concat([train_df, extra], ignore_index=True)


def _sample_context(rng, n):
    profile = rng.integers(0, len(DEFAULT_PROFILES), size=n)
    age_ranges = [(0, 7), (8, 14), (15, 21), (22, 59), (60, 119), (120, 180), (181, 730)]
    weight_ranges = [(.8, 3), (2, 6), (4, 9), (7, 19), (20, 60), (60, 100), (110, 240)]
    return pd.DataFrame({
        "profile_id": [DEFAULT_PROFILES[i]["profile_id"] for i in profile],
        "age_days": [int(rng.integers(age_ranges[i][0], age_ranges[i][1] + 1)) for i in profile],
        "weight_kg": [round(float(rng.uniform(*weight_ranges[i])), 3) for i in profile],
        "floor_wet": rng.random(n) < .35,
        "adverse_hours": rng.choice([0., 2., 6., 8., 12.], size=n),
    })


def generate_synthetic(train_real_df, n=10000, seed=42):
    """Fit a bounded, correlated-noise simulator using training states only."""
    base = train_real_df.dropna(subset=ENV_FEATURES).drop_duplicates("environment_group")
    if base.empty or n < 1:
        raise ValueError("Cần trạng thái train hợp lệ và n > 0.")
    if "split" in base and not base["split"].eq("train").all():
        raise ValueError("Bộ sinh chỉ được nhận các trạng thái thuộc train.")
    rng = np.random.default_rng(seed)
    n_near = int(n * .8)
    indices = rng.integers(0, len(base), size=n_near)
    parents = base.iloc[indices]
    values = base[ENV_FEATURES].to_numpy(dtype=float)
    std = values.std(axis=0)
    standardized = (values - values.mean(axis=0)) / np.maximum(std, 1e-6)
    covariance = np.cov(standardized, rowvar=False) if len(values) > 1 else np.eye(3)
    covariance = .5 * np.nan_to_num(covariance) + .5 * np.eye(3)
    # These perturbation caps are project simulation settings, not sensor accuracy claims.
    noise_scale = np.minimum(np.maximum(std * .05, [.1, .3, 5.]), [.4, 2., 40.])
    near = parents[ENV_FEATURES].to_numpy(dtype=float) + rng.multivariate_normal(np.zeros(3), covariance, n_near) * noise_scale
    for j, feature in enumerate(ENV_FEATURES):
        near[:, j] = np.clip(near[:, j], *SENSOR_BOUNDS[feature])
    near_df = pd.DataFrame(near, columns=ENV_FEATURES)
    near_df["source"] = "synthetic_near_real"
    near_df["parent_environment_group"] = parents["environment_group"].to_numpy()
    near_df["scenario_id"] = "bounded_correlated_perturbation"
    n_scenario = n - n_near
    scenario = pd.DataFrame({"temperature_c": rng.uniform(18, 38, n_scenario),
                             "humidity_pct": rng.uniform(40, 100, n_scenario),
                             "co2_ppm": rng.uniform(400, 6000, n_scenario)})
    scenario["source"] = "synthetic_scenario"
    scenario["parent_environment_group"] = None
    scenario["scenario_id"] = "broad_environment_assumptions"
    result = pd.concat([near_df, scenario], ignore_index=True)
    context = _sample_context(rng, n)
    result = pd.concat([result, context], axis=1)
    result["assumed_context"] = True
    result["split"] = "train"
    result["generation_seed"] = seed
    result["environment_group"] = [_group_id(x) for x in result[ENV_FEATURES].itertuples(index=False, name=None)]
    return _label_frame(result)


def generate_stress_test(n=2000, seed=2026):
    """A separate boundary grid, never fitted to real validation/test readings."""
    rng = np.random.default_rng(seed)
    result = pd.DataFrame({
        "temperature_c": rng.choice([17.9, 18., 19.9, 20., 25.9, 26., 26.1, 27., 27.1, 27.9, 28., 29.9, 30., 31.9, 32., 32.1, 33.9, 34., 35.], n),
        "humidity_pct": rng.choice([45., 74.9, 75., 75.1, 84.9, 85., 85.1, 95.], n),
        "co2_ppm": rng.choice([500., 2999., 3000., 3001., 4999., 5000., 5001.], n),
    })
    result = pd.concat([result, _sample_context(rng, n)], axis=1)
    result["source"] = "synthetic_boundary_evaluation"
    result["assumed_context"] = True
    result["split"] = "stress_test"
    result["scenario_id"] = "held_out_boundary_grid"
    result["parent_environment_group"] = None
    result["generation_seed"] = seed
    result["environment_group"] = [_group_id(x) for x in result[ENV_FEATURES].itertuples(index=False, name=None)]
    return _label_frame(result)


def generate_validation_scenarios(n=2000, seed=2027):
    """Predeclared continuous validation scenarios, separate from boundary test.

    Uses no real validation/test values. This is simulator validation, not an
    independent clinical validation set. Its distribution is a project choice.
    """
    rng = np.random.default_rng(seed)
    frame = pd.DataFrame({"temperature_c": rng.uniform(18, 38, n),
                          "humidity_pct": rng.uniform(40, 100, n),
                          "co2_ppm": rng.uniform(400, 6000, n)})
    frame = pd.concat([frame, _sample_context(rng, n)], axis=1)
    frame["source"] = "synthetic_validation"
    frame["assumed_context"] = True
    frame["split"] = "validation_synthetic"
    frame["scenario_id"] = "predeclared_continuous_validation"
    frame["parent_environment_group"] = None
    frame["generation_seed"] = seed
    frame["environment_group"] = [_group_id(x) for x in frame[ENV_FEATURES].itertuples(index=False, name=None)]
    return _label_frame(frame)
