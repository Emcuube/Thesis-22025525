"""Versioned environmental-risk heuristics; these are not disease diagnoses.

The supplied threshold table contains overlapping risk factors and unspecified
AND/OR operators. This module makes those project choices explicit. Disease
applicability depends on supplied animal context; missing context is never
replaced with a default age, weight, dry floor or exposure duration.
"""

from __future__ import annotations

from math import isfinite
from typing import Any, Mapping


RULE_VERSION = "environmental-risk-2.0.0"
DISEASE_KEYS = ("app", "ped", "ecoli", "heat_stress")
LABEL_NAMES = {
    "app": "Nguy cơ môi trường liên quan viêm phổi – màng phổi (APP)",
    "ped": "Nguy cơ môi trường liên quan tiêu chảy PED ở lợn con",
    "ecoli": "Nguy cơ môi trường liên quan phân trắng / E. coli ở lợn con",
    "heat_stress": "Nguy cơ stress nhiệt",
}
LEVEL_NAMES = {0: "Thấp theo rule", 1: "Cảnh báo", 2: "Cảnh báo cao"}
LABEL_SOURCE = "environmental_threshold_heuristic_not_clinical_diagnosis"

# Configuration is intentionally JSON serializable so exported labels and model
# artifacts can record the exact interpretation used to generate their targets.
RULE_CONFIG = {
    "units": {
        "temperature_c": "degC", "humidity_pct": "%RH", "co2_ppm": "ppm",
        "age_days": "days", "weight_kg": "kg", "adverse_hours": "hours",
    },
    "app": {
        "age_min_days": 60.0, "age_max_days": 180.0,
        "weight_min_kg": 20.0, "weight_max_kg": 100.0,
        "small_pig_temperature_c": [20.0, 26.0],
        "large_pig_temperature_c": [18.0, 24.0],
        "large_pig_min_weight_kg": 60.0,
        "warning_co2_ppm": 3000.0, "high_co2_ppm": 5000.0,
        "warning_humidity_pct": 75.0, "high_humidity_pct": 85.0,
        "prolonged_adverse_hours": 6.0,
        "warning_logic": "CO2 >= 3000 OR RH > 75 OR temperature outside applicable band",
        "high_logic": "CO2 >= 5000 OR (RH > 85 AND adverse_hours >= 6)",
    },
    "ped": {
        "max_age_days": 21.0, "newborn_max_age_days": 7.0,
        "age_temperature_bands": [
            [7.0, 30.0, 32.0], [14.0, 28.0, 32.0], [21.0, 26.0, 28.0],
        ],
        "warning_humidity_pct": 75.0, "high_humidity_pct": 85.0,
        "newborn_high_cold_temperature_c": 28.0,
        "warning_logic": "temperature below age band OR RH > 75 OR wet floor",
        "high_logic": "(age <= 7 AND temperature < 28) OR (RH > 85 AND wet floor)",
    },
    "ecoli": {
        "max_age_days": 21.0,
        "age_temperature_bands": [
            [7.0, 32.0, 34.0], [14.0, 28.0, 32.0], [21.0, 26.0, 28.0],
        ],
        "warning_humidity_pct": 75.0, "high_humidity_pct": 85.0,
        "high_cold_deficit_c": 2.0,
        "warning_logic": "temperature below age band OR RH > 75",
        "high_logic": "temperature <= age minimum - 2 AND RH > 85",
    },
    "heat_stress": {
        "min_weight_kg": 20.0, "min_age_days": 60.0,
        "warning_temperature_c": 27.0, "high_temperature_c": 32.0,
        "warning_logic": "temperature > 27",
        "high_logic": "temperature >= 32",
    },
    "interpretation_notes": [
        "Environmental risk labels do not establish pathogen exposure or disease.",
        "APP applies to the table's 20–100 kg or 60–180 day profiles.",
        "PED is limited to the first 21 days for this prototype; its week 2–3 temperature bands are project assumptions.",
        "The 6-hour prolonged exposure threshold is a project assumption, not a diagnostic threshold.",
        "Heat-stress high warning starts at 32 degC for the defined grower/adult profiles.",
        "Known out-of-profile context is not_applicable, not a declaration that the animal cannot have the disease.",
    ],
}


def _number(name: str, value: Any, *, optional: bool = False) -> float | None:
    if value is None and optional:
        return None
    if isinstance(value, bool):
        raise ValueError(f"{name} phải là số hữu hạn, không phải boolean.")
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError(f"{name} phải là số hữu hạn.") from exc
    if not isfinite(number):
        raise ValueError(f"{name} phải là số hữu hạn.")
    return number


def _or_context(
    age: float | None,
    weight: float | None,
    age_matches: bool,
    weight_matches: bool,
) -> bool | None:
    """Three-valued OR: a missing alternative is not automatically false."""
    if (age is not None and age_matches) or (weight is not None and weight_matches):
        return True
    if age is not None and weight is not None:
        return False
    return None


def _risk(
    key: str,
    applicable: bool | None,
    level: int | None,
    reasons: list[str],
    missing_fields: list[str] | None = None,
    *,
    metric_fields: tuple[str, ...] | list[str] = (),
) -> dict[str, Any]:
    missing = list(dict.fromkeys(missing_fields or []))
    if applicable is None:
        status = "missing_context"
        level = None
    elif not applicable:
        status = "not_applicable"
        level = 0
    elif missing:
        status = "partial_context"
    else:
        status = "assessed"
    return {
        "name": LABEL_NAMES[key],
        "level": level,
        "level_name": LEVEL_NAMES.get(level, "Chưa đủ thông tin"),
        "status": status,
        "applicable": applicable,
        "reasons": reasons,
        "metric_fields": list(dict.fromkeys(metric_fields)),
        "missing_fields": missing,
    }


def _minimum_temperature(age: float, bands: list[list[float]]) -> float:
    for maximum_age, minimum, _maximum in bands:
        if age <= maximum_age:
            return minimum
    raise ValueError("Tuổi nằm ngoài phạm vi rule lợn con.")


def evaluate_rules(
    temperature_c: float,
    humidity_pct: float,
    co2_ppm: float,
    age_days: float | None = None,
    weight_kg: float | None = None,
    floor_wet: bool | None = None,
    adverse_hours: float | None = None,
) -> dict[str, Any]:
    """Return independent ordinal environmental-risk labels for four problems.

    Levels are 0=low by this rule, 1=warning, 2=high warning. Missing age/weight
    can make a level unassessable (None). A partial-context level is only the
    lower bound justified by known inputs. Inactive disease profiles have level
    0 and an explicit ``not_applicable`` status so they remain distinguishable
    from fully assessed low-risk profiles.
    """
    temperature = _number("temperature_c", temperature_c)
    humidity = _number("humidity_pct", humidity_pct)
    co2 = _number("co2_ppm", co2_ppm)
    age = _number("age_days", age_days, optional=True)
    weight = _number("weight_kg", weight_kg, optional=True)
    duration = _number("adverse_hours", adverse_hours, optional=True)
    if not 0.0 <= humidity <= 100.0:
        raise ValueError("humidity_pct phải nằm trong [0, 100].")
    if co2 <= 0.0:
        raise ValueError("co2_ppm phải lớn hơn 0; số đo 0 cần được kiểm tra là lỗi cảm biến.")
    if age is not None and age < 0.0:
        raise ValueError("age_days không được âm.")
    if weight is not None and weight <= 0.0:
        raise ValueError("weight_kg phải lớn hơn 0.")
    if duration is not None and duration < 0.0:
        raise ValueError("adverse_hours không được âm.")
    if floor_wet is not None and not isinstance(floor_wet, bool):
        raise ValueError("floor_wet phải là true, false hoặc null.")

    risks: dict[str, dict[str, Any]] = {}
    config = RULE_CONFIG["app"]
    app_applies = _or_context(
        age, weight,
        age is not None and config["age_min_days"] <= age <= config["age_max_days"],
        weight is not None and config["weight_min_kg"] <= weight <= config["weight_max_kg"],
    )
    if app_applies is None:
        missing = [name for name, value in (("age_days", age), ("weight_kg", weight)) if value is None]
        risks["app"] = _risk("app", None, None, ["Chưa xác định được nhóm tuổi/khối lượng áp dụng rule APP."], missing)
    elif not app_applies:
        risks["app"] = _risk("app", False, 0, ["Ngoài nhóm 20–100 kg hoặc 60–180 ngày của bảng môi trường này."])
    else:
        reasons: list[str] = []
        metric_fields: list[str] = []
        missing = []
        level = 0
        if co2 >= config["warning_co2_ppm"]:
            level = 1
            reasons.append("CO₂ ≥ 3.000 ppm.")
            metric_fields.append("co2_ppm")
        if humidity > config["warning_humidity_pct"]:
            level = max(level, 1)
            reasons.append("Độ ẩm > 75% RH.")
            metric_fields.append("humidity_pct")
        if weight is not None and config["weight_min_kg"] <= weight <= config["weight_max_kg"]:
            band = config["small_pig_temperature_c"] if weight < config["large_pig_min_weight_kg"] else config["large_pig_temperature_c"]
            low, high = band
        else:
            # With age alone, only temperatures outside BOTH weight-specific
            # bands are unambiguously adverse. Do not invent a weight band.
            low, high = 18.0, 26.0
            missing.append("weight_kg")
        if temperature < low or temperature > high:
            level = max(level, 1)
            reasons.append(f"Nhiệt độ ngoài khoảng {low:g}–{high:g}°C có thể đánh giá với bối cảnh hiện có.")
            metric_fields.append("temperature_c")
        if co2 >= config["high_co2_ppm"]:
            level = 2
            reasons.append("CO₂ ≥ 5.000 ppm: cảnh báo môi trường cao theo rule.")
        if humidity > config["high_humidity_pct"]:
            if duration is None:
                missing.append("adverse_hours")
            elif duration >= config["prolonged_adverse_hours"]:
                level = 2
                reasons.append("Độ ẩm > 85% RH và điều kiện bất lợi kéo dài ít nhất 6 giờ.")
        risks["app"] = _risk("app", True, level, reasons or ["Chưa chạm ngưỡng cảnh báo APP theo các thông tin đã biết."],
                             missing, metric_fields=metric_fields)

    for key in ("ped", "ecoli"):
        config = RULE_CONFIG[key]
        if age is None:
            risks[key] = _risk(key, None, None, ["Cần tuổi lợn để chọn khoảng nhiệt độ và phạm vi áp dụng."], ["age_days"])
            continue
        if age > config["max_age_days"]:
            risks[key] = _risk(key, False, 0, ["Ngoài nhóm lợn con 0–21 ngày được mô hình hoá trong bảng này."])
            continue
        minimum = _minimum_temperature(age, config["age_temperature_bands"])
        reasons = []
        metric_fields = []
        missing = []
        level = 0
        if temperature < minimum:
            level = 1
            reasons.append(f"Nhiệt độ dưới mức {minimum:g}°C của nhóm tuổi.")
            metric_fields.append("temperature_c")
        if humidity > config["warning_humidity_pct"]:
            level = max(level, 1)
            reasons.append("Độ ẩm > 75% RH.")
            metric_fields.append("humidity_pct")
        if key == "ped":
            if floor_wet is True:
                level = max(level, 1)
                reasons.append("Nền chuồng ướt.")
            elif floor_wet is None:
                missing.append("floor_wet")
            if age <= config["newborn_max_age_days"] and temperature < config["newborn_high_cold_temperature_c"]:
                level = 2
                reasons.append("Lợn sơ sinh 0–7 ngày ở nhiệt độ dưới 28°C.")
            if humidity > config["high_humidity_pct"] and floor_wet is True:
                level = 2
                reasons.append("Độ ẩm > 85% RH đồng thời nền ướt.")
        elif temperature <= minimum - config["high_cold_deficit_c"] and humidity > config["high_humidity_pct"]:
            level = 2
            reasons.append("Nhiệt độ thấp hơn mức tối thiểu ít nhất 2°C đồng thời độ ẩm > 85% RH.")
        risks[key] = _risk(key, True, level, reasons or ["Chưa chạm ngưỡng cảnh báo theo các thông tin đã biết."],
                           missing, metric_fields=metric_fields)

    config = RULE_CONFIG["heat_stress"]
    heat_applies = _or_context(
        age, weight,
        age is not None and age >= config["min_age_days"],
        weight is not None and weight >= config["min_weight_kg"],
    )
    if heat_applies is None:
        missing = [name for name, value in (("age_days", age), ("weight_kg", weight)) if value is None]
        risks["heat_stress"] = _risk("heat_stress", None, None, ["Chưa xác định được bối cảnh lợn lớn/lợn thịt/lợn nái."], missing)
    elif not heat_applies:
        risks["heat_stress"] = _risk("heat_stress", False, 0, ["Ngoài bối cảnh lợn ≥ 20 kg hoặc ≥ 60 ngày của rule stress nhiệt này."])
    elif temperature >= config["high_temperature_c"]:
        reason = "Nhiệt độ ≥ 32°C trong bối cảnh lợn lớn."
        metric_fields = ["temperature_c"]
        if humidity > 75.0:
            reason += " Độ ẩm cao làm điều kiện tản nhiệt bất lợi hơn."
            metric_fields.append("humidity_pct")
        risks["heat_stress"] = _risk("heat_stress", True, 2, [reason], metric_fields=metric_fields)
    elif temperature > config["warning_temperature_c"]:
        risks["heat_stress"] = _risk("heat_stress", True, 1, ["Nhiệt độ > 27°C trong bối cảnh lợn lớn."],
                                     metric_fields=("temperature_c",))
    else:
        risks["heat_stress"] = _risk("heat_stress", True, 0, ["Nhiệt độ chưa vượt 27°C trong bối cảnh lợn lớn."])

    return {
        "rule_version": RULE_VERSION,
        "label_source": LABEL_SOURCE,
        "environment_warning": bool(co2 >= 3000.0 or humidity > 75.0),
        "risks": risks,
    }


def label_sample(sample: Mapping[str, Any]) -> dict[str, Any]:
    """Convenience entry point ignoring identifiers and provenance columns."""
    fields = (
        "temperature_c", "humidity_pct", "co2_ppm", "age_days",
        "weight_kg", "floor_wet", "adverse_hours",
    )
    return evaluate_rules(**{field: sample.get(field) for field in fields})
