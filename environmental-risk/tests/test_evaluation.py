"""Meaningful metric, context coverage, and validation-only selection checks."""
import unittest

import numpy as np
import pandas as pd

from pig_risk.evaluation import (
    confusion_matrices, evaluate_predictor, evaluate_probabilities,
    select_candidate, summarize_scores,
)
from pig_risk.rules import DISEASE_KEYS


def reference_frame():
    frame = pd.DataFrame(index=range(5))
    for key in DISEASE_KEYS:
        frame[f"risk_{key}_level"] = [0, 1, 2, 2, 1]
        frame[f"risk_{key}_status"] = ["assessed", "assessed", "assessed", "not_applicable", "partial_context"]
    return frame


def good_probabilities():
    one_head = np.array([[.8, .1, .1], [.1, .8, .1], [.1, .2, .7], [1., 0., 0.], [1., 0., 0.]])
    return np.repeat(one_head[:, None, :], len(DISEASE_KEYS), axis=1)


class DummyPredictor:
    metadata = {"training_seconds": 2.0}

    def probabilities(self, frame):
        return good_probabilities()[:len(frame)]


class EvaluationTests(unittest.TestCase):
    def test_unknown_and_out_of_profile_do_not_inflate_or_damage_primary_metrics(self):
        scores = evaluate_predictor(DummyPredictor(), reference_frame(), model_name="dummy", dataset_name="validation")
        self.assertTrue(scores["n_applicable"].eq(3).all())
        self.assertTrue(scores["n_excluded"].eq(2).all())
        self.assertTrue(scores["accuracy"].eq(1).all())
        self.assertTrue(scores["macro_f1"].eq(1).all())
        self.assertTrue(scores["severity_mae"].eq(0).all())
        self.assertTrue(scores["severity_mse"].eq(0).all())
        self.assertTrue(scores["severity_rmse"].eq(0).all())
        self.assertTrue(scores["support_high"].eq(1).all())
        expected_nll = -np.log([.8, .8, .7]).mean()
        np.testing.assert_allclose(scores["log_loss"], expected_nll)
        expected_brier = np.mean([.06, .06, .14])
        np.testing.assert_allclose(scores["brier_multiclass"], expected_brier)
        matrices = confusion_matrices(DummyPredictor(), reference_frame())
        for matrix in matrices.values():
            np.testing.assert_array_equal(matrix, np.eye(3, dtype=int))

    def test_unobserved_severity_and_single_binary_class_are_explicitly_unvalidated(self):
        frame = reference_frame().iloc[:1].copy()
        values = np.zeros((1, 4, 3)); values[:, :, 0] = 1
        scores = evaluate_probabilities(values, frame, model_name="dummy", dataset_name="validation")
        self.assertTrue(scores["support_high"].eq(0).all())
        self.assertTrue(scores["n_classes_observed"].eq(1).all())
        self.assertTrue(scores["missing_truth_levels"].eq("1;2").all())
        self.assertFalse(scores["high_level_evaluable"].any())
        self.assertTrue(scores["pr_auc"].isna().all())
        self.assertTrue(scores["recall_risk"].isna().all())
        self.assertTrue(scores["balanced_accuracy"].isna().all())

    def test_scores_average_heads_equally_and_missing_head_is_ineligible(self):
        scores = evaluate_predictor(DummyPredictor(), reference_frame(), model_name="dummy", dataset_name="validation")
        scores.loc[0, "macro_f1"] = 0.0
        scores.loc[0, "n_applicable"] = 3000
        summary = summarize_scores(scores)
        self.assertEqual(summary.iloc[0]["macro_f1"], .75)
        self.assertEqual(summary.iloc[0]["n_heads_assessed"], 4)
        missing_head = reference_frame()
        missing_head["risk_ped_status"] = "missing_context"
        scores = evaluate_predictor(DummyPredictor(), missing_head, model_name="dummy", dataset_name="validation")
        summary = summarize_scores(scores)
        self.assertTrue(pd.isna(summary.iloc[0]["macro_f1"]))
        self.assertFalse(summary.iloc[0]["eligible_for_selection"])
        with self.assertRaises(ValueError):
            select_candidate(summary)

    def test_warning_false_negative_and_severity_distance_are_counted(self):
        values = good_probabilities()
        values[2, :, :] = [1., 0., 0.]  # True high -> predicted low, two severity steps.
        scores = evaluate_probabilities(values, reference_frame(), model_name="dummy", dataset_name="test")
        self.assertTrue(scores["missed_warnings"].eq(1).all())
        np.testing.assert_allclose(scores["recall_risk"], .5)
        np.testing.assert_allclose(scores["severity_mae"], 2 / 3)
        np.testing.assert_allclose(scores["severity_mse"], 4 / 3)
        np.testing.assert_allclose(scores["severity_rmse"], np.sqrt(4 / 3))
        self.assertTrue(np.isfinite(scores["log_loss"]).all())  # Exact zero scores are clipped.

    def test_selection_uses_validation_and_predeclared_tie_breakers_only(self):
        summary = pd.DataFrame([
            {"model": "validation_best", "dataset": "validation", "macro_f1": .90, "recall_risk": .90,
             "n_heads_assessed": 4, "inference_ms_per_row": 5.},
            {"model": "close_recall_best", "dataset": "validation", "macro_f1": .898, "recall_risk": .95,
             "n_heads_assessed": 4, "inference_ms_per_row": 10.},
            {"model": "test_best", "dataset": "test", "macro_f1": 1., "recall_risk": 1.,
             "n_heads_assessed": 4, "inference_ms_per_row": .01},
            {"model": "incomplete", "dataset": "validation", "macro_f1": 1., "recall_risk": 1.,
             "n_heads_assessed": 3, "inference_ms_per_row": .01},
        ])
        self.assertEqual(select_candidate(summary), "close_recall_best")
        self.assertEqual(select_candidate(summary, f1_tolerance=0), "validation_best")
        with self.assertRaises(ValueError):
            select_candidate(summary.loc[summary["dataset"].eq("test")])
        summary.loc[1, "recall_risk"] = .90
        self.assertEqual(select_candidate(summary), "validation_best")

    def test_missing_latency_and_non_finite_recall_have_deterministic_ties(self):
        summary = pd.DataFrame([
            {"model": "Zulu", "dataset": "validation", "macro_f1": .9, "recall_risk": .9,
             "n_heads_assessed": 4, "inference_ms_per_row": np.nan},
            {"model": "Alpha", "dataset": "validation", "macro_f1": .9, "recall_risk": .9,
             "n_heads_assessed": 4, "inference_ms_per_row": np.nan},
            {"model": "InvalidRecall", "dataset": "validation", "macro_f1": .9, "recall_risk": np.inf,
             "n_heads_assessed": 4, "inference_ms_per_row": .01},
        ])
        self.assertEqual(select_candidate(summary), "Alpha")
        summary["recall_risk"] = np.nan
        # No usable recall: finite speed is the next declared criterion.
        self.assertEqual(select_candidate(summary), "InvalidRecall")
        summary["inference_ms_per_row"] = np.nan
        self.assertEqual(select_candidate(summary), "Alpha")

    def test_invalid_probabilities_and_duplicate_head_summaries_are_rejected(self):
        for broken in (np.zeros((5, 4, 3)), np.ones((5, 4)), np.full((5, 4, 3), np.nan)):
            with self.assertRaises(ValueError):
                evaluate_probabilities(broken, reference_frame(), model_name="bad", dataset_name="validation")
        invalid_labels = reference_frame()
        invalid_labels["risk_app_level"] = invalid_labels["risk_app_level"].astype(float)
        invalid_labels.loc[0, "risk_app_level"] = 1.5
        with self.assertRaises(ValueError):
            evaluate_probabilities(good_probabilities(), invalid_labels, model_name="bad", dataset_name="validation")
        scores = evaluate_predictor(DummyPredictor(), reference_frame(), model_name="dummy", dataset_name="validation")
        with self.assertRaises(ValueError):
            summarize_scores(pd.concat([scores, scores]))


if __name__ == "__main__":
    unittest.main()
