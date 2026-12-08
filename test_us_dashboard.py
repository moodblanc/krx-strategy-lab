import datetime as dt
import json
from pathlib import Path
import unittest

import sys
ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import build_us_feed  # noqa: E402


class FeedTests(unittest.TestCase):
    def setUp(self):
        self.fixture = json.loads((ROOT / "house-ptr-parsed.fixture.json").read_text(encoding="utf-8"))

    def test_verified_house_report_fixture_matches_requested_fields(self):
        self.assertEqual(self.fixture["name"], "Hon. Mike Kelly")
        self.assertEqual(self.fixture["filed"], "2026-12-04")
        self.assertEqual(len(self.fixture["rows"]), 2)
        purchase, sale = self.fixture["rows"]
        self.assertEqual((purchase["owner_name"], purchase["date"], purchase["amount"]),
                         ("spouse", "2026-11-18", "$50,001 - $100,000"))
        self.assertEqual((sale["owner_name"], sale["ticker"], sale["date"], sale["amount"]),
                         ("spouse", "MCD", "2026-11-12", "$1,001 - $15,000"))
        self.assertTrue(self.fixture["url"].startswith("https://disclosures-clerk.house.gov/"))
        self.assertEqual(16, (dt.date.fromisoformat(self.fixture["filed"]) -
                              dt.date.fromisoformat(purchase["date"])).days)

    def test_feed_is_us_only_and_13f_is_explicitly_not_connected(self):
        feed = build_us_feed.empty_feed(dt.datetime(2026, 12, 8, tzinfo=dt.timezone.utc))
        self.assertEqual(feed["fund_13f"]["status"], "not_connected")
        self.assertEqual(feed["fund_13f"]["entries"], [])
        self.assertNotIn("krx", json.dumps(feed, ensure_ascii=False).lower())
        self.assertFalse(feed["coverage"]["complete_for_all_members"])
        self.assertFalse(feed["coverage"]["real_time"])

    def test_dashboard_displays_source_fields_and_parser_caveats(self):
        html = (ROOT / "index.html").read_text(encoding="utf-8")
        for text in ("자동 파싱 주의", "실시간도 전체 의원 목록도 아닙니다", "SEC Form 13F — 미연동",
                     "owner", "거래일", "제출일", "amount_range", "source_url", "us-filings-feed.json"):
            self.assertIn(text, html)
        self.assertIn("noopener noreferrer", html)
        self.assertNotIn("data.sec.gov", html)

    def test_collector_uses_bundled_parser_not_external_skill_absolute_path(self):
        source = (ROOT / "build_us_feed.py").read_text(encoding="utf-8")
        self.assertIn("ptr.py", source)
        self.assertNotIn("/home/", source)
        self.assertIn("license", (ROOT / "LICENSE-HOUSE-PTR.txt").read_text(encoding="utf-8").lower())


if __name__ == "__main__":
    unittest.main()
