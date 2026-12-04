"""Comparable class axes, label masking and saved classical predictor contract."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
import os
import subprocess
import sys

import joblib
import numpy as np
import pandas as pd

from pig_risk.candidates import ClassicalPredictor, train_classical
from pig_risk.model import load_predictor
from pig_risk.rules import DISEASE_KEYS


def samples(n=45):
    rows = []
    for index in range(n):
        level = index % 3
        record = dict(temperature_c=20.0 + level * 7 + index * .01,
                      humidity_pct=50.0 + level * 20, co2_ppm=500.0 + level * 2300,
                      age_days=90.0, weight_kg=40.0, floor_wet=bool(index % 2), adverse_hours=float(index % 12))
        for key in DISEASE_KEYS:
            record[f"risk_{key}_level"] = level
            record[f"risk_{key}_status"] = "assessed"
        rows.append(record)
    return pd.DataFrame(rows)


class ClassicalCandidateTests(unittest.TestCase):
    def test_lr_preprocessing_never_uses_validation_values(self):
        train = samples()
        before = train.copy(deep=True)
        validation = samples(9)
        validation["temperature_c"] = 1_000_000.0
        predictor, _ = train_classical("Logistic Regression", train, validation)
        self.assertAlmostEqual(predictor.encoder["median"][0], train["temperature_c"].median(), places=4)
        self.assertLess(predictor.encoder["median"][0], 100)
        pd.testing.assert_frame_equal(before, train)

    def test_partial_unknown_and_out_of_profile_are_not_negative_training_labels(self):
        train = samples()
        train["risk_ped_level"] = None
        train["risk_ped_status"] = "missing_context"
        train.loc[train["risk_app_level"].eq(0), "risk_app_status"] = "not_applicable"
        predictor, _ = train_classical("Random Forest", train, samples(9))
        probability = predictor.probabilities(samples(9))
        self.assertEqual(probability.shape, (9, 4, 3))
        np.testing.assert_allclose(probability.sum(axis=-1), 1.0)
        np.testing.assert_allclose(probability[:, 0, 0], 0.0)
        np.testing.assert_allclose(probability[:, 1], 1.0 / 3.0)
        self.assertEqual(predictor.metadata["untrained_heads"], ["ped"])
        infant = dict(temperature_c=27.0, humidity_pct=90.0, co2_ppm=700.0,
                      age_days=3.0, weight_kg=2.0, floor_wet=True, adverse_hours=8.0)
        response = predictor.predict(infant)
        ped = next(risk for risk in response["risks"] if risk["key"] == "ped")
        self.assertIsNone(ped["level"])

    def test_saved_bundle_roundtrip_preserves_scores_and_context_abstention(self):
        predictor, _ = train_classical("Logistic Regression", samples(), samples(9))
        expected = predictor.probabilities(samples(6))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "model.joblib"
            predictor.save(path)
            restored = ClassicalPredictor.from_state(joblib.load(path))
            np.testing.assert_allclose(restored.probabilities(samples(6)), expected)
            np.testing.assert_allclose(load_predictor(path).probabilities(samples(6)), expected)
            result = restored.predict(dict(temperature_c=29.0, humidity_pct=80.0, co2_ppm=650.0))
            self.assertTrue(all(row["level"] is None for row in result["risks"]))
            self.assertFalse(result["clinical_diagnosis"])

    def test_constant_head_preserves_its_actual_level(self):
        train = samples()
        train["risk_app_level"] = 2
        predictor, _ = train_classical("Random Forest", train, samples(9))
        np.testing.assert_allclose(predictor.probabilities(samples(4))[:, 0], [[0, 0, 1]] * 4)

    @unittest.skipUnless(importlib.util.find_spec("catboost"), "CatBoost not installed")
    def test_catboost_has_three_probability_columns(self):
        predictor, _ = train_classical("CatBoost", samples(), samples(12))
        probability = predictor.probabilities(samples(6))
        self.assertEqual(probability.shape, (6, 4, 3))
        self.assertTrue(np.isfinite(probability).all())
        np.testing.assert_allclose(probability.sum(axis=-1), 1.0)

    @unittest.skipUnless(importlib.util.find_spec("xgboost"), "XGBoost not installed")
    def test_xgboost_maps_non_contiguous_severity_labels(self):
        train = samples().loc[lambda frame: frame["risk_app_level"].ne(1)].copy()
        validation = samples(12).loc[lambda frame: frame["risk_app_level"].ne(1)].copy()
        predictor, _ = train_classical("XGBoost", train, validation)
        probability = predictor.probabilities(samples(6))
        self.assertEqual(probability.shape, (6, 4, 3))
        np.testing.assert_allclose(probability[:, :, 1], 0.0)
        np.testing.assert_allclose(probability.sum(axis=-1), 1.0)

    @unittest.skipUnless(importlib.util.find_spec("xgboost"), "XGBoost not installed")
    def test_xgboost_imports_in_a_fresh_process_without_global_library_overrides(self):
        environment = {key: value for key, value in os.environ.items()
                       if not key.startswith("DYLD_") and key != "KMP_DUPLICATE_LIB_OK"}
        command = ("from pig_risk.runtime import ensure_xgboost_runtime; "
                   "ensure_xgboost_runtime(); import xgboost; print(xgboost.__version__)")
        completed = subprocess.run([sys.executable, "-c", command], env=environment,
                                   capture_output=True, text=True, timeout=30)
        self.assertEqual(completed.returncode, 0, completed.stderr)


if __name__ == "__main__":
    unittest.main()
