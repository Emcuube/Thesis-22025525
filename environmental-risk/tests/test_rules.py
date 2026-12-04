"""Boundary and missing-context checks for the versioned labeling contract."""

import unittest

from pig_risk.rules import DISEASE_KEYS, RULE_VERSION, evaluate_rules, label_sample


class EnvironmentalRuleTests(unittest.TestCase):
    def sample(self, **updates):
        inputs = dict(
            temperature_c=22.0, humidity_pct=60.0, co2_ppm=700.0,
            age_days=90.0, weight_kg=50.0, floor_wet=False, adverse_hours=0.0,
        )
        inputs.update(updates)
        return evaluate_rules(**inputs)

    def test_unknown_context_remains_unknown_even_with_bad_environment(self):
        result = evaluate_rules(35.0, 95.0, 5500.0)
        self.assertTrue(result["environment_warning"])
        for key in DISEASE_KEYS:
            self.assertIsNone(result["risks"][key]["level"])
            self.assertEqual(result["risks"][key]["status"], "missing_context")

    def test_unmeasured_floor_is_not_replaced_with_dry(self):
        result = self.sample(temperature_c=31.0, humidity_pct=90.0, age_days=3.0, weight_kg=4.0, floor_wet=None)
        ped = result["risks"]["ped"]
        self.assertEqual(ped["level"], 1)
        self.assertEqual(ped["status"], "partial_context")
        self.assertIn("floor_wet", ped["missing_fields"])
        wet = self.sample(temperature_c=31.0, humidity_pct=90.0, age_days=3.0, weight_kg=4.0, floor_wet=True)
        self.assertEqual(wet["risks"]["ped"]["level"], 2)

    def test_app_co2_boundary_is_inclusive(self):
        for co2, expected in ((2999.999, 0), (3000.0, 1), (4999.999, 1), (5000.0, 2)):
            with self.subTest(co2=co2):
                self.assertEqual(self.sample(co2_ppm=co2)["risks"]["app"]["level"], expected)

    def test_app_humidity_is_strict_and_requires_prolonged_exposure_for_high(self):
        cases = ((75.0, 6.0, 0), (75.001, 0.0, 1), (85.0, 6.0, 1), (85.001, 5.999, 1), (85.001, 6.0, 2))
        for humidity, duration, expected in cases:
            with self.subTest(humidity=humidity, duration=duration):
                self.assertEqual(self.sample(humidity_pct=humidity, adverse_hours=duration)["risks"]["app"]["level"], expected)

    def test_unknown_duration_does_not_become_six_hours(self):
        risk = self.sample(humidity_pct=90.0, adverse_hours=None)["risks"]["app"]
        self.assertEqual(risk["level"], 1)
        self.assertEqual(risk["status"], "partial_context")
        self.assertIn("adverse_hours", risk["missing_fields"])

    def test_app_weight_selects_temperature_band_at_sixty_kg(self):
        self.assertEqual(self.sample(temperature_c=25.0, weight_kg=59.99)["risks"]["app"]["level"], 0)
        self.assertEqual(self.sample(temperature_c=25.0, weight_kg=60.0)["risks"]["app"]["level"], 1)
        self.assertEqual(self.sample(temperature_c=24.0, weight_kg=60.0)["risks"]["app"]["level"], 0)

    def test_age_without_weight_does_not_invent_app_weight_band(self):
        risk = self.sample(temperature_c=19.0, weight_kg=None)["risks"]["app"]
        self.assertEqual(risk["level"], 0)  # Within one possible band; exact weight still needed.
        self.assertEqual(risk["status"], "partial_context")
        self.assertIn("weight_kg", risk["missing_fields"])
        self.assertEqual(self.sample(temperature_c=17.0, weight_kg=None)["risks"]["app"]["level"], 1)

    def test_newborn_ped_cold_boundary_is_strict(self):
        self.assertEqual(self.sample(temperature_c=28.0, age_days=3.0, weight_kg=4.0)["risks"]["ped"]["level"], 1)
        self.assertEqual(self.sample(temperature_c=27.999, age_days=3.0, weight_kg=4.0)["risks"]["ped"]["level"], 2)

    def test_ecoli_high_requires_both_cold_deficit_and_high_humidity(self):
        cases = ((30.0, 85.0, 1), (30.0, 85.001, 2), (30.001, 90.0, 1), (32.0, 90.0, 1))
        for temperature, humidity, expected in cases:
            with self.subTest(temperature=temperature, humidity=humidity):
                risk = self.sample(temperature_c=temperature, humidity_pct=humidity, age_days=3.0, weight_kg=4.0)["risks"]["ecoli"]
                self.assertEqual(risk["level"], expected)

    def test_piglet_temperature_bands_change_with_week(self):
        for age, temperature, expected in ((7.0, 31.0, 1), (8.0, 31.0, 0), (15.0, 25.9, 1), (21.0, 26.0, 0)):
            with self.subTest(age=age, temperature=temperature):
                risk = self.sample(temperature_c=temperature, age_days=age, weight_kg=5.0)["risks"]["ecoli"]
                self.assertEqual(risk["level"], expected)

    def test_risks_overlap_instead_of_forcing_one_disease(self):
        risks = self.sample(temperature_c=27.0, humidity_pct=90.0, age_days=3.0, weight_kg=4.0, floor_wet=True)["risks"]
        self.assertEqual(risks["ped"]["level"], 2)
        self.assertEqual(risks["ecoli"]["level"], 2)
        self.assertEqual(risks["app"]["status"], "not_applicable")
        self.assertEqual(risks["heat_stress"]["status"], "not_applicable")

    def test_not_applicable_is_distinct_from_assessed_low(self):
        risks = self.sample()["risks"]
        self.assertEqual(risks["app"]["status"], "assessed")
        self.assertEqual(risks["app"]["level"], 0)
        self.assertEqual(risks["ped"]["status"], "not_applicable")
        self.assertEqual(risks["ped"]["level"], 0)

    def test_heat_thresholds_and_neonatal_context(self):
        for temperature, expected in ((27.0, 0), (27.001, 1), (31.999, 1), (32.0, 2)):
            with self.subTest(temperature=temperature):
                self.assertEqual(self.sample(temperature_c=temperature)["risks"]["heat_stress"]["level"], expected)
        self.assertEqual(self.sample(temperature_c=33.0, age_days=3.0, weight_kg=4.0)["risks"]["heat_stress"]["status"], "not_applicable")

    def test_invalid_inputs_are_rejected_instead_of_labeled_safe(self):
        for updates in (
            {"temperature_c": float("nan")}, {"humidity_pct": float("inf")},
            {"humidity_pct": 100.1}, {"humidity_pct": -0.1}, {"co2_ppm": 0.0},
            {"age_days": -1.0}, {"weight_kg": 0.0}, {"adverse_hours": -1.0},
            {"floor_wet": "false"}, {"temperature_c": True},
        ):
            with self.subTest(updates=updates), self.assertRaises(ValueError):
                self.sample(**updates)

    def test_mapping_entry_point_preserves_rule_version(self):
        result = label_sample(dict(temperature_c=24, humidity_pct=60, co2_ppm=700, id="ignored"))
        self.assertEqual(result["rule_version"], RULE_VERSION)
        self.assertEqual(tuple(result["risks"]), DISEASE_KEYS)
        self.assertFalse(result["environment_warning"])


if __name__ == "__main__":
    unittest.main()
