#!/usr/bin/env python3
"""Build a public-source-only House PTR JSON feed for the static dashboard.

This project includes the MIT-licensed House PTR parser in ptr.py.
The collector only reads public U.S. House Clerk indexes and PTR PDFs. SEC 13F
is intentionally not connected. No KRX dataset or trading functions exist.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
from pathlib import Path
import sys
from typing import Any

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import ptr as house_ptr  # noqa: E402

HOUSE_PORTAL = "https://disclosures-clerk.house.gov/FinancialDisclosure"


def utc_now() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0)


def empty_feed(now: dt.datetime) -> dict[str, Any]:
    return {
        "schema_version": 1,
        "generated_at": now.isoformat(),
        "source": "U.S. House Clerk public financial disclosure index and PTR PDFs",
        "source_url": HOUSE_PORTAL,
        "coverage": {
            "status": "pending",
            "scope": "House PTR reports filed in the recent lookback window, capped by the configured report limit",
            "complete_for_all_members": False,
            "real_time": False,
            "last_index_checked_at": None,
            "latest_filing_date": None,
            "reports_scanned": 0,
            "report_limit": None,
            "lookback_days": None,
        },
        "house_ptrs": [],
        "fund_13f": {
            "status": "not_connected",
            "as_of": None,
            "entries": [],
            "note": "SEC Form 13F is not connected in this project; an empty list is not evidence of zero filings or positions.",
        },
        "warnings": [
            "Not real-time and not a complete all-member feed: this run only covers recent House PTR index entries up to its configured limit.",
            "PTR rows are automatically parsed from PDFs and may be misrecognized; inspect each linked original PDF before relying on a row.",
            "Disclosures are delayed; amount values are filing ranges, not exact transaction values.",
            "This is public filing research, not investment advice, an instruction to copy a trade, or an order feed.",
        ],
        "collection_errors": [],
    }


def collect(since: dt.date, max_reports: int, pdf_dir: Path, now: dt.datetime) -> dict[str, Any]:
    feed = empty_feed(now)
    feed["coverage"]["report_limit"] = max_reports
    feed["coverage"]["lookback_days"] = (now.date() - since).days
    years = range(since.year, now.year + 1)
    candidates: list[dict[str, Any]] = []
    errors: list[str] = []
    for year in years:
        try:
            candidates.extend(house_ptr.select(
                house_ptr.load_index(year), kind="P", since=since.isoformat()
            ))
        except Exception as exc:  # keep other year's index usable
            errors.append(f"House {year} index: {type(exc).__name__}: {exc}")
    candidates.sort(key=lambda row: (row.get("filed") or "", row.get("doc_id", "")), reverse=True)
    selected = candidates[:max_reports]
    if not candidates:
        errors.append("No House PTR index entries were returned for the configured lookback window.")

    for filing in selected:
        try:
            _, report = house_ptr._fetch_and_read(
                filing["doc_id"], int(filing["year"]), str(pdf_dir), filing.get("filed")
            )
            if report is None:
                errors.append(f"House {filing['doc_id']}: PDF text extraction unavailable (install poppler-utils).")
                continue
            # The original document URL is kept on every extracted transaction.
            source_url = report.get("url") or filing["url"]
            for transaction in report.get("rows", []):
                feed["house_ptrs"].append({
                    "doc_id": filing["doc_id"],
                    "member": report.get("name") or filing.get("name"),
                    "district": report.get("district") or filing.get("district"),
                    "owner": transaction.get("owner_name"),
                    "asset": transaction.get("asset"),
                    "ticker": transaction.get("ticker"),
                    "transaction": transaction.get("type_name"),
                    "trade_date": transaction.get("date"),
                    "filed_date": report.get("filed") or filing.get("filed"),
                    "amount_range": transaction.get("amount"),
                    "days_to_disclose": transaction.get("days_to_disclose"),
                    "parse_review": "automatic_unverified",
                    "source_url": source_url,
                })
        except Exception as exc:
            errors.append(f"House {filing.get('doc_id', 'unknown')}: {type(exc).__name__}: {exc}")

    feed["house_ptrs"].sort(
        key=lambda row: (row.get("filed_date") or "", row.get("trade_date") or ""),
        reverse=True,
    )
    feed["coverage"].update({
        "status": "partial" if feed["house_ptrs"] or not errors else "pending",
        "last_index_checked_at": now.isoformat(),
        "latest_filing_date": max(
            (row["filed_date"] for row in feed["house_ptrs"] if row.get("filed_date")),
            default=max((row.get("filed") for row in selected if row.get("filed")), default=None),
        ),
        "reports_scanned": len(selected),
    })
    feed["collection_errors"] = errors
    return feed


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=ROOT / "us-filings-feed.json")
    parser.add_argument("--since-days", type=int, default=60)
    parser.add_argument("--max-reports", type=int, default=12)
    parser.add_argument("--pdf-dir", type=Path, default=ROOT / ".cache" / "ptr-pdfs")
    args = parser.parse_args(argv)
    if args.since_days < 1 or args.max_reports < 1:
        parser.error("--since-days and --max-reports must be positive")
    now = utc_now()
    feed = collect(now.date() - dt.timedelta(days=args.since_days), args.max_reports, args.pdf_dir, now)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(feed, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(
        f"Wrote {args.out}: PTR transactions={len(feed['house_ptrs'])}, "
        f"reports scanned={feed['coverage']['reports_scanned']}, "
        f"latest filing={feed['coverage']['latest_filing_date']}, "
        f"13F={feed['fund_13f']['status']}"
    )
    # Preserve the feed and diagnostics for review; CI should not silently claim
    # full coverage when a source or parser fails.
    return 0 if feed["coverage"]["status"] == "partial" and not feed["collection_errors"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
