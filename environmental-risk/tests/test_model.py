"""Serving invariants and portable preprocessing/checkpoint contract."""
import tempfile
import unittest
from pathlib import Path

import numpy as np
import pandas as pd
import torch

from pig_risk.model import Predictor, build_network, fit_encoder, load_predictor, train_model, _targets
from pig_risk.rules import RULE_VERSION


class ModelTests(unittest.TestCase):
    def setUp(self):
        torch.manual_seed(42)
        torch.set_num_threads(2)
        self.conditions = dict(temperature_c=33.0, humidity_pct=86.0, co2_ppm=3200.0,
                               age_days=100.0, weight_kg=60.0, floor_wet=False, adverse_hours=3.0)
        frame = pd.DataFrame([self.conditions, {**self.conditions, "temperature_c": 23.0}])
        self.predictor = Predictor(build_network(), fit_encoder(frame),
                                   {"model_version": "test", "rule_version": RULE_VERSION})

    def test_saved_model_keeps_identical_probabilities_and_unknown_context_policy(self):
        frame = pd.DataFrame([self.conditions])
        expected = self.predictor.probabilities(frame)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "model.pt"
            self.predictor.save(path)
            restored = load_predictor(path)
            np.testing.assert_allclose(restored.probabilities(frame), expected, rtol=1e-6, atol=1e-7)
            result = restored.predict({key: self.conditions[key] for key in ("temperature_c", "humidity_pct", "co2_ppm")})
            self.assertTrue(all(item["level"] is None for item in result["risks"]))
            self.assertEqual(result["alerts"], [])
            self.assertFalse(result["assessment_complete"])

    def test_out_of_profile_is_distinct_from_low_risk_and_has_no_score(self):
        result = self.predictor.predict(self.conditions)
        risks = {item["key"]: item for item in result["risks"]}
        self.assertEqual(risks["ped"]["context_status"], "not_applicable")
        self.assertIsNone(risks["ped"]["level"])
        self.assertIsNone(risks["ped"]["model_scores"])
        self.assertIsNotNone(risks["heat_stress"]["model_scores"])
        self.assertFalse(result["clinical_diagnosis"])

    def test_unknown_wet_floor_abstains_from_ped_without_inventing_dry_floor(self):
        result = self.predictor.predict({**self.conditions, "age_days": 3.0, "weight_kg": 2.0, "floor_wet": None})
        risk = next(item for item in result["risks"] if item["key"] == "ped")
        self.assertEqual(risk["context_status"], "partial_context")
        self.assertIsNone(risk["level"])
        self.assertIn("floor_wet", risk["missing_fields"])

    def test_training_stays_finite_when_an_entire_head_is_unlabelled(self):
        frame = pd.DataFrame([{**self.conditions, "risk_app_level": i % 3,
                               "risk_ped_level": None, "risk_ecoli_level": i % 2,
                               "risk_heat_stress_level": i % 3} for i in range(12)])
        fitted, history = train_model(frame.iloc[:8], frame.iloc[8:], epochs=2, progress=False)
        self.assertTrue(np.isfinite(history[["train_loss", "validation_loss"]].to_numpy()).all())
        self.assertTrue(np.isfinite(fitted.probabilities(frame)).all())

    def test_out_of_profile_and_partial_context_are_not_negative_training_labels(self):
        frame = pd.DataFrame([dict(risk_app_level=0, risk_app_status="not_applicable",
                                   risk_ped_level=1, risk_ped_status="partial_context",
                                   risk_ecoli_level=None, risk_ecoli_status="missing_context",
                                   risk_heat_stress_level=0, risk_heat_stress_status="assessed")])
        self.assertEqual(_targets(frame).tolist(), [[-1, -1, -1, 0]])


if __name__ == "__main__":
    unittest.main()
