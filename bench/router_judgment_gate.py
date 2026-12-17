#!/usr/bin/env python3
"""Authorize one outgoing model call against the local experiment ledger."""
import json
import sys
from pathlib import Path

from router_judgment_budget import BudgetDenied, JudgmentBudget


def main():
    try:
        request = json.load(sys.stdin)
        if not isinstance(request, dict):
            raise ValueError("expected a request object")
        JudgmentBudget(Path(request["ledger"])).authorize_send(
            request["pair"], request["arm"], request["stage"], request["requestId"], request["boundMicroUsd"],
        )
    except (OSError, ValueError, KeyError, TypeError, BudgetDenied) as error:
        print(f"local budget gate denied request: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
