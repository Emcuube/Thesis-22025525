"""HTTP contract tests; the actual saved model is exercised by the project smoke check."""

from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from pig_risk.api import create_app


BASE_INPUT = {"temperature_c": 31.0, "humidity_pct": 82.0, "co2_ppm": 700.0}


class RecordingPredictor:
    def __init__(self):
        self.calls = []

    def predict(self, conditions):
        self.calls.append(conditions)
        return {
            "model_version": "test-model",
            "risks": [
                {"key": "ped", "level": None, "context_status": "insufficient_context", "model_scores": None},
                {"key": "app", "level": 1, "context_status": "assessed", "model_scores": {"0": .1, "1": .6, "2": .3}},
                {"key": "heat_stress", "level": 0, "context_status": "assessed", "model_scores": {"0": .95, "1": .04, "2": .01}},
            ],
            "prediction_kind": "unexpected-overridden-value",
            "clinical_diagnosis": True,
        }


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.predictor = RecordingPredictor()
        self.client_context = TestClient(create_app(predictor=self.predictor))
        self.client = self.client_context.__enter__()

    def tearDown(self):
        self.client_context.__exit__(None, None, None)

    def test_predict_passes_unknown_context_without_inventing_values(self):
        response = self.client.post("/predict", json=BASE_INPUT)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["prediction_kind"], "environmental_risk")
        self.assertFalse(response.json()["clinical_diagnosis"])
        observed = self.predictor.calls[-1]
        self.assertIsNone(observed["age_days"])
        self.assertIsNone(observed["weight_kg"])
        self.assertIsNone(observed["floor_wet"])
        self.assertIsNone(observed["adverse_hours"])

    def test_context_is_forwarded_and_false_floor_is_preserved(self):
        body = dict(BASE_INPUT, age_days=100, weight_kg=60, floor_wet=False, adverse_hours=2)
        response = self.client.post("/predict", json=body)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.predictor.calls[-1], body)

    def test_invalid_measurements_and_context_are_rejected(self):
        for changed in (
            {"humidity_pct": 101},
            {"humidity_pct": -1},
            {"temperature_c": 61},
            {"co2_ppm": 0},
            {"age_days": -1},
            {"weight_kg": 0},
            {"floor_wet": "false"},
            {"floor_wet": 1},
            {"adverse_hours": -1},
            {"humidity_pct": "82"},
            {"temperature_c": True},
            {"unknown_parameter": 1},
        ):
            with self.subTest(changed=changed):
                self.assertEqual(self.client.post("/predict", json=dict(BASE_INPUT, **changed)).status_code, 422)
        missing = dict(BASE_INPUT)
        del missing["co2_ppm"]
        self.assertEqual(self.client.post("/predict", json=missing).status_code, 422)
        self.assertEqual(len(self.predictor.calls), 0)

    def test_non_finite_numbers_return_validation_error(self):
        for value in ("NaN", "Infinity", "-Infinity"):
            body = '{"temperature_c":' + value + ',"humidity_pct":82,"co2_ppm":700}'
            response = self.client.post("/predict", content=body, headers={"content-type": "application/json"})
            with self.subTest(value=value):
                self.assertEqual(response.status_code, 422)
                self.assertTrue(response.json()["detail"])
        self.assertEqual(len(self.predictor.calls), 0)

    def test_health_and_label_metadata(self):
        response = self.client.get("/health")
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json()["model_loaded"])
        response = self.client.get("/labels")
        self.assertEqual(response.status_code, 200)
        self.assertEqual({item["key"] for item in response.json()["labels"]}, {"app", "ped", "ecoli", "heat_stress"})
        self.assertFalse(response.json()["clinical_diagnosis"])
        self.assertEqual(response.json()["percent_kind"], "model_warning_score")
        self.assertIn("chưa hiệu chuẩn", response.json()["percent_meaning"])

    def test_warning_percentage_sums_warning_classes_and_includes_practical_steps(self):
        response = self.client.post("/predict", json=BASE_INPUT)
        risks = {item["key"]: item for item in response.json()["risks"]}
        self.assertEqual(risks["app"]["risk_percent"], 90.0)
        self.assertEqual(risks["app"]["level"], 1)
        self.assertTrue(risks["app"]["recommendations"])
        self.assertTrue(all(set(item) == {"action", "reason"} for item in risks["app"]["recommendations"]))
        self.assertEqual(risks["heat_stress"]["risk_percent"], 5.0)
        self.assertEqual(risks["heat_stress"]["recommendations"], [])
        self.assertIsNone(risks["ped"]["risk_percent"])
        self.assertEqual(risks["ped"]["recommendations"], [])
        self.assertEqual(response.json()["percent_kind"], "model_warning_score")

    def test_missing_model_keeps_health_available_and_predict_unready(self):
        with tempfile.TemporaryDirectory() as directory:
            absent = Path(directory) / "missing.pt"
            with TestClient(create_app(model_path=absent)) as client:
                self.assertEqual(client.get("/health").json()["status"], "not_ready")
                response = client.post("/predict", json=BASE_INPUT)
                self.assertEqual(response.status_code, 503)
                self.assertEqual(response.json()["detail"]["code"], "model_not_found")

    def test_model_loader_runs_once_for_multiple_requests(self):
        with tempfile.TemporaryDirectory() as directory:
            model = Path(directory) / "model.pt"
            model.touch()
            with patch("pig_risk.model.load_predictor", return_value=self.predictor) as loader:
                with TestClient(create_app(model_path=model)) as client:
                    self.assertEqual(client.post("/predict", json=BASE_INPUT).status_code, 200)
                    self.assertEqual(client.post("/predict", json=BASE_INPUT).status_code, 200)
                loader.assert_called_once_with(model)


if __name__ == "__main__":
    unittest.main()
