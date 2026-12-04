"""Tests for preservation, sensor validity, context provenance and split isolation."""
import hashlib
from pathlib import Path
import tempfile
import unittest

import pandas as pd

from pig_risk.data_pipeline import (
    DEFAULT_PROFILES, TARGET_COLUMNS, add_missing_context_examples, contextualize, generate_stress_test,
    generate_synthetic, prepare_real, split_real_groups,
)


class DataPipelineTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "input.csv"
        records = []
        for i in range(12):
            records.append(dict(id=i, captured_at=f"2026-09-24T03:{i:02d}:00Z", device="P1" if i < 6 else "P2",
                                temp_1=20 + i, temp_2=20 + i,
                                humi_1=50 + i, humi_2=50 + i, co2_1=500 + i, co2_2=500 + i))
        self.raw = pd.DataFrame(records)

    def tearDown(self):
        self.tmp.cleanup()

    def prepare(self):
        self.raw.to_csv(self.path, index=False)
        return prepare_real(self.path)

    def test_every_raw_row_retained_without_inventing_demographics(self):
        result, audit = self.prepare()
        self.assertEqual(result.id.tolist(), self.raw.id.tolist())
        pd.testing.assert_frame_equal(result[self.raw.columns], pd.read_csv(self.path))
        self.assertTrue(result[TARGET_COLUMNS].isna().all().all())
        self.assertTrue(result.age_days.isna().all())
        self.assertEqual(audit["unknown_context_rows"], 12)
        self.assertEqual(audit["source_sha256"], hashlib.sha256(self.path.read_bytes()).hexdigest())

    def test_invalid_sensor_removed_before_mean_and_invalid_rows_not_dropped(self):
        self.raw.loc[0, "co2_1"] = 0
        self.raw.loc[0, "co2_2"] = 500
        self.raw.loc[1, ["humi_1", "humi_2"]] = [110, -1]
        result, audit = self.prepare()
        self.assertEqual(result.loc[0, "co2_ppm"], 500)
        self.assertEqual(result.loc[0, "co2_1"], 0)
        self.assertEqual(result.loc[0, "co2_ppm_valid_sensor_count"], 1)
        self.assertTrue(pd.isna(result.loc[1, "humidity_pct"]))
        self.assertEqual(result.loc[1, "risk_app_status"], "insufficient_data")
        self.assertEqual(len(result), 12)
        self.assertEqual(audit["sensor_invalid_values"]["humidity_pct"], 2)
        expanded = contextualize(result, unique_states=False)
        self.assertEqual(len(expanded), 12 * len(DEFAULT_PROFILES))
        self.assertTrue(expanded.loc[expanded.id.eq(1), TARGET_COLUMNS].isna().all().all())

    def test_context_expansion_and_split_do_not_leak_parent_states(self):
        self.raw.loc[1, ["temp_1", "temp_2", "humi_1", "humi_2", "co2_1", "co2_2"]] = self.raw.loc[
            0, ["temp_1", "temp_2", "humi_1", "humi_2", "co2_1", "co2_2"]].values
        result, _ = self.prepare()
        groups = split_real_groups(result)
        result["split"] = result.environment_group.map(groups)
        expanded = contextualize(result)
        all_rows = contextualize(result, unique_states=False)
        self.assertEqual(len(expanded), 11 * len(DEFAULT_PROFILES))
        self.assertEqual(len(all_rows), 12 * len(DEFAULT_PROFILES))
        self.assertTrue(expanded.assumed_context.all())
        self.assertEqual(expanded.groupby("environment_group")["split"].nunique().max(), 1)
        self.assertTrue(expanded[TARGET_COLUMNS].notna().all().all())
        train = result.loc[result["split"].eq("train")]
        synthetic = generate_synthetic(train, n=100, seed=99)
        parent_groups = set(synthetic.parent_environment_group.dropna())
        self.assertTrue(parent_groups.issubset(set(train.environment_group)))
        self.assertTrue(parent_groups.isdisjoint(set(result.loc[~result["split"].eq("train"), "environment_group"])))
        with self.assertRaisesRegex(ValueError, "train"):
            generate_synthetic(result, n=100)
        pd.testing.assert_frame_equal(synthetic, generate_synthetic(train, n=100, seed=99))

    def test_missing_context_copies_mask_uncertain_targets_and_stay_in_train(self):
        real, _ = self.prepare()
        train = contextualize(real)
        train["split"] = "train"
        output = add_missing_context_examples(train, fraction=1, seed=43)
        self.assertEqual(len(output), 2 * len(train))
        pd.testing.assert_frame_equal(output.iloc[:len(train)].reset_index(drop=True), train, check_dtype=False)
        extra = output.iloc[len(train):]
        self.assertTrue(extra[["age_days", "weight_kg", "floor_wet", "adverse_hours"]].isna().any(axis=1).all())
        unknown_found = False
        for key in ("app", "ped", "ecoli", "heat_stress"):
            incomplete = extra[f"risk_{key}_status"].isin(["missing_context", "partial_context"])
            unknown_found |= bool(incomplete.any())
            self.assertTrue(extra.loc[incomplete, f"risk_{key}_level"].isna().all())
        self.assertTrue(unknown_found)
        self.assertEqual(set(output.parent_environment_group), set(train.parent_environment_group))
        train.loc[0, "split"] = "test"
        with self.assertRaisesRegex(ValueError, "train"):
            add_missing_context_examples(train)

    def test_stress_test_is_separate_and_labeled(self):
        stress = generate_stress_test(n=40)
        self.assertEqual(len(stress), 40)
        self.assertTrue(stress["split"].eq("stress_test").all())
        self.assertTrue(stress.parent_environment_group.isna().all())
        self.assertTrue(stress[TARGET_COLUMNS].notna().all().all())
        self.assertTrue(stress.assumed_context.all())


if __name__ == "__main__":
    unittest.main()
