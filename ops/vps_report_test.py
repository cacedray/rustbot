"""Tests for the daily summary in vps_report.py.  python -m unittest ops/vps_report_test.py"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import vps_report  # noqa: E402

DAY = 1_760_832_000  # 2025-10-19T00:00:00Z, any midnight works
END = DAY + 86400


def sample(minute, up=True, cpu=10.0, mem=2000, containers=None):
    return {"t": DAY + minute * 60 + 1, "cpu": cpu, "mem": mem, "memTotal": 8000,
            "up": up, "missing": [], "c": containers or {}}


class SummariseTest(unittest.TestCase):

    def test_a_full_healthy_day_is_100_percent(self):
        s = vps_report.summarise([sample(m) for m in range(1440)], DAY, END)
        self.assertEqual(s["uptime"], 100)
        self.assertEqual(s["hostUptime"], 100)
        self.assertEqual(s["down"], [])

    def test_missing_minutes_count_as_down_for_host_and_rustbot(self):
        # The box was off 10:00-10:29: no samples, and that is the record.
        samples = [sample(m) for m in range(1440) if not 600 <= m < 630]
        s = vps_report.summarise(samples, DAY, END)
        self.assertAlmostEqual(s["hostUptime"], 100 * 1410 / 1440)
        self.assertAlmostEqual(s["uptime"], 100 * 1410 / 1440)
        self.assertEqual(s["down"], [(DAY + 600 * 60, 30)])

    def test_a_sampled_but_unhealthy_minute_is_rustbot_down_not_host_down(self):
        samples = [sample(m, up=not 100 <= m < 105) for m in range(1440)]
        s = vps_report.summarise(samples, DAY, END)
        self.assertEqual(s["hostUptime"], 100)
        self.assertEqual(s["upMinutes"], 1435)
        self.assertEqual(s["down"], [(DAY + 100 * 60, 5)])

    def test_a_mid_day_install_is_not_reported_as_an_outage(self):
        installed = DAY + 720 * 60
        s = vps_report.summarise([sample(m) for m in range(720, 1440)], DAY, END, installed)
        self.assertEqual(s["uptime"], 100)
        self.assertTrue(s["partial"])

    def test_average_and_peak_with_the_time_of_the_peak(self):
        samples = [sample(0, cpu=10, mem=1000), sample(1, cpu=90, mem=3000),
                   sample(2, cpu=20, mem=2000)]
        s = vps_report.summarise(samples, DAY, DAY + 180)
        self.assertAlmostEqual(s["cpu"]["avg"], 40)
        self.assertEqual(s["cpu"]["peak"], 90)
        self.assertEqual(s["cpu"]["at"], DAY + 61)
        self.assertEqual(s["mem"]["peak"], 3000)

    def test_a_sample_with_no_cpu_delta_is_skipped_not_counted_as_zero(self):
        # The first sample after a reboot has nothing to diff against.
        samples = [sample(0, cpu=None), sample(1, cpu=50)]
        s = vps_report.summarise(samples, DAY, DAY + 120)
        self.assertEqual(s["cpu"]["avg"], 50)

    def test_containers_are_listed_in_report_order(self):
        c = {"bmgateway": {"mem": 100, "cpu": 0.01}, "rustplusapp": {"mem": 400, "cpu": 0.2}}
        s = vps_report.summarise([sample(0, containers=c)], DAY, DAY + 60)
        self.assertEqual(list(s["containers"]), ["rustplusapp", "bmgateway"])

    def test_render_has_no_em_dash(self):
        samples = [sample(m, up=m != 5) for m in range(60)]
        embed = vps_report.render("2025-10-19", vps_report.summarise(samples, DAY, DAY + 3600), 4)
        self.assertNotIn("—", embed["description"] + embed["title"])

    def test_a_day_with_no_samples_says_so(self):
        embed = vps_report.render("2025-10-19", vps_report.summarise([], DAY, END), 4)
        self.assertIn("No samples", embed["description"])


if __name__ == "__main__":
    unittest.main()
