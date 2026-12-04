"""Percentage semantics and abstentions must survive presentation changes."""

import copy
import unittest

from pig_risk.presentation import add_risk_presentation, warning_percent


class PresentationTests(unittest.TestCase):
    def risk(self, **changes):
        return dict(key="app", level=2, context_status="assessed",
                    model_scores={"0": .1, "1": .2, "2": .7}, **changes)

    def test_percent_is_warning_mass_rather_than_max_class_or_severity_average(self):
        risk = self.risk()
        self.assertEqual(warning_percent(risk), 90.0)
        risk["model_scores"] = {"0": .333333, "1": .333333, "2": .333333}
        self.assertEqual(warning_percent(risk), 66.7)

    def test_unknown_and_not_applicable_do_not_become_zero_percent(self):
        for status in ("insufficient_context", "not_applicable", "model_head_not_trained"):
            risk = self.risk()
            risk["context_status"] = status
            result = add_risk_presentation({"risks": [risk]})["risks"][0]
            self.assertIsNone(result["risk_percent"])
            self.assertEqual(result["recommendations"], [])

    def test_malformed_scores_are_not_disguised_as_valid_percentages(self):
        for scores in (None, {}, {"0": .1, "1": .2}, {"0": 1, "1": 1, "2": 1},
                       {"0": -.1, "1": .2, "2": .9}, {"0": False, "1": .1, "2": .9},
                       {"0": float("nan"), "1": .1, "2": .9},
                       {"0": .1, "1": float("inf"), "2": .9},
                       {"0": ".1", "1": .2, "2": .7}):
            with self.subTest(scores=scores):
                risk = self.risk()
                risk["model_scores"] = scores
                self.assertIsNone(warning_percent(risk))

    def test_low_risk_has_percent_and_no_treatment_recommendation(self):
        risk = self.risk()
        risk.update(level=0, model_scores={"0": .99, "1": .009, "2": .001})
        result = add_risk_presentation({"risks": [risk]})["risks"][0]
        self.assertEqual(result["risk_percent"], 1.0)
        self.assertEqual(result["recommendations"], [])

    def test_presentation_does_not_mutate_predictor_response(self):
        original = {"risks": [self.risk()]}
        saved = copy.deepcopy(original)
        result = add_risk_presentation(original)
        self.assertEqual(original, saved)
        result["risks"][0]["recommendations"][0]["action"] = "changed"
        self.assertNotEqual(add_risk_presentation(original)["risks"][0]["recommendations"][0]["action"], "changed")


if __name__ == "__main__":
    unittest.main()
