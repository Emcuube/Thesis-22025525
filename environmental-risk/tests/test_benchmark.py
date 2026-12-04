import json
import tempfile
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

from pig_risk.benchmark import SoftVotingPredictor, validation_ranking
from pig_risk.candidates import ClassicalPredictor
from pig_risk.model import fit_encoder, load_predictor
from pig_risk.rules import RULE_VERSION


class BenchmarkTests(unittest.TestCase):
    def setUp(self):
        self.frame = pd.DataFrame([dict(temperature_c=30., humidity_pct=80., co2_ppm=600.,
                                       age_days=90., weight_kg=40., floor_wet=False, adverse_hours=0.)])
        self.encoder = fit_encoder(self.frame)

    def constant(self, level, name):
        return ClassicalPredictor([{"levels": [level], "estimator": None} for _ in range(4)], self.encoder,
                                  {"model_name": name, "model_version": "test", "rule_version": RULE_VERSION})

    def test_hybrid_uses_equal_probabilities_and_preserves_unknown_context(self):
        a, b = self.constant(0, "CatBoost"), self.constant(2, "TabM")
        hybrid = SoftVotingPredictor([a, b])
        values = hybrid.probabilities(self.frame)
        np.testing.assert_allclose(values[0], [[.5, 0., .5]] * 4)
        result = hybrid.predict({"temperature_c": 30., "humidity_pct": 80., "co2_ppm": 600.})
        self.assertTrue(all(item["level"] is None for item in result["risks"]))

    def test_selection_manifest_loads_chosen_classical_model_instead_of_tabm(self):
        expected = self.constant(2, "Random Forest")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            expected.save(root / "candidates/rf/model.joblib")
            (root / "selected_model.json").write_text(json.dumps({"format": "selected_model",
                "artifact": "candidates/rf/model.joblib", "model_name": "Random Forest"}))
            restored = load_predictor(root / "selected_model.json")
            self.assertEqual(restored.metadata["model_name"], "Random Forest")
            np.testing.assert_allclose(restored.probabilities(self.frame), expected.probabilities(self.frame))

    def test_validation_score_uses_declared_weights_and_ignores_test(self):
        rows = []
        for dataset, f1 in [("validation_measured_context", .5), ("validation_synthetic", 1.), ("test", 0.)]:
            rows.append(dict(model="A", dataset=dataset, macro_f1=f1, recall_risk=.8,
                             n_heads_assessed=4, eligible_for_selection=True, train_seconds=1.))
        ranking = validation_ranking(pd.DataFrame(rows), {"A": 3.})
        self.assertAlmostEqual(ranking.iloc[0]["selection_score"], .65)
        self.assertEqual(ranking.iloc[0]["dataset"], "validation")


if __name__ == "__main__":
    unittest.main()
