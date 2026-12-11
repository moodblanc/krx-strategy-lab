import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent


class KrxPagesIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.html = (ROOT / "index.html").read_text(encoding="utf-8")
        cls.client = (ROOT / "krx-private-data.js").read_text(encoding="utf-8")
        cls.css = (ROOT / "krx-panel.css").read_text(encoding="utf-8")
        cls.ui = (ROOT / "backtest-ui.js").read_text(encoding="utf-8")
        cls.engine = (ROOT / "backtest-engine.js").read_text(encoding="utf-8")

    def test_panel_loads_the_fixed_snapshot_through_the_worker(self):
        self.assertIn("moodblanc/krx-strategy-private-data", self.client)
        self.assertIn("data/latest.json", self.client)
        self.assertIn('value="data/latest.json"', self.html)
        self.assertIn("fetchWorkerFile", self.client)
        worker_client = (ROOT / "worker-client.js").read_text(encoding="utf-8")
        self.assertIn("https://krx-worker-password-prototype.dydgml5522.workers.dev", worker_client)
        self.assertIn("cache: 'no-store'", worker_client)
        self.assertIn("credentials: 'omit'", worker_client)
        self.assertIn("headers.Authorization = `Bearer ${sessionToken}`", worker_client)
        self.assertNotIn("credentials: 'include'", worker_client)
        self.assertNotIn("api.github.com", self.client + (ROOT / "krx-backtest-data.js").read_text(encoding="utf-8"))
        self.assertNotIn("Authorization:", (ROOT / "worker-client.js").read_text(encoding="utf-8"))
        self.assertNotIn("krx_open_api", self.html + self.client)

    def test_session_bearer_is_memory_only_and_forwarded_only_to_the_backtest_worker(self):
        worker_client = (ROOT / "worker-client.js").read_text(encoding="utf-8")
        backtest_worker = (ROOT / "backtest-worker.js").read_text(encoding="utf-8")
        self.assertIn("let sessionToken = null", worker_client)
        self.assertIn("getWorkerSessionToken()", self.ui)
        self.assertIn("sessionToken });", self.ui)
        self.assertIn("setWorkerSessionToken(event.data.sessionToken)", backtest_worker)
        self.assertIn("clearWorkerSessionToken()", backtest_worker)
        self.assertNotRegex(worker_client + self.ui + backtest_worker, r"localStorage|sessionStorage|document\.cookie")

    def test_market_dates_are_displayed_separately_without_a_public_krx_feed(self):
        for market in ("KOSPI", "KOSDAQ"):
            self.assertIn(f'data-krx-date="{market}"', self.html)
            self.assertIn(f'data-krx-rows="{market}"', self.html)
        self.assertIn('type="module"', self.html)
        self.assertIn("mountKrxPrivateDataPanel", self.html)
        self.assertFalse((ROOT / "data" / "latest.json").exists())
        self.assertNotIn("krx", (ROOT / "us-filings-feed.json").read_text(encoding="utf-8").lower())

    def test_token_warning_and_real_backtest_controls_are_visible(self):
        self.assertIn("GitHub PAT와 KRX API 키는 Worker의 비밀값", self.html)
        self.assertIn("data-worker-password", self.html)
        self.assertNotIn("data-backtest-token", self.html)
        self.assertNotIn("data-krx-token", self.html)
        self.assertIn("실제 백테스트 실행", self.html)
        self.assertIn('backtest-ui.js', self.html)
        self.assertIn('2021-12-08', self.html)
        self.assertIn('2026-12-04', self.html)
        self.assertIn('Strategy E', self.html)
        self.assertIn('매도세 18bp', self.html)

    def test_actual_ema_engine_does_not_offer_unimplemented_periods(self):
        self.assertIn("field('빠른 EMA','emaFast',50,'일', {options:[50]})", self.html)
        self.assertIn("field('느린 EMA','emaSlow',200,'일',{options:[200]})", self.html)
        self.assertIn('거래대금 기준은 당일 또는 20일 평균 중 선택할 수 있습니다', self.html)

    def test_us_ptr_ui_and_local_responsive_styles_are_preserved(self):
        for marker in ("filingPanel", "ptrList", "ptrCoverageBadge", "House Clerk", "SEC Form 13F — 미연동"):
            self.assertIn(marker, self.html)
        self.assertIn("./krx-panel.css", self.html)
        self.assertIn("@media(max-width:850px)", self.css)
        self.assertIn("overflow:auto", self.css)


if __name__ == "__main__":
    unittest.main()
