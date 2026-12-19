#!/usr/bin/env python3
"""Chai Corner Café — Customer Refund Decision Tool (refund.py)

Single-file tool that decides whether a customer refund should be APPROVED,
REJECTED, or sent to the manager (ASK_MANAGER), based on the café refund SOP.

Source of truth: "Cafe refund SOP (1).pdf" (Chai Corner Café — Standard
Operating Procedure: Customer Refunds). If this script and the SOP ever
disagree, follow the SOP.

SOP rules (summary):
  1. A refund is allowed only within 7 days of purchase.
  2. The customer must show the bill.
  3. Food or drink that has been opened gets no refund.
  4. Refunds above ₹1,500 need manager approval.

Decision:
  - If any of rules 1 to 3 fails: Reject.
  - If rules 1 to 3 pass and the amount is above ₹1,500: Ask manager.
  - Otherwise: Approve.
  - Refunds are paid back the same way the customer paid (cash or UPI).

Usage examples:
  Interactive (prompts for inputs):
    python refund.py

  CLI arguments:
    python refund.py --days 3 --bill yes --opened no --amount 500 --method cash

  JSON output:
    python refund.py --days 2 --bill yes --opened no --amount 1800 --method upi --json

  Mix (provide some args; missing ones are prompted):
    python refund.py --days 2 --amount 500
"""

from __future__ import annotations

import argparse
import json
import sys
from typing import Any

# SOP constants
MAX_DAYS = 7  # "within 7 days of purchase" => days_since_purchase <= 7
MANAGER_APPROVAL_THRESHOLD = 1500  # "above ₹1,500" => amount > 1500
VALID_PAYMENT_METHODS = {"cash", "upi"}


def _configure_stdout() -> None:
    """Best-effort UTF-8 stdout so ₹ renders correctly on Windows consoles."""
    for stream_name in ("stdout", "stderr"):
        stream = getattr(sys, stream_name, None)
        if stream is not None and hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8")
            except Exception:
                pass


def parse_bool(value: str, field_name: str) -> bool:
    """Parse a yes/no-style value into a bool.

    Accepts (case-insensitive): yes, y, true, t, 1, no, n, false, f, 0.
    """
    normalized = value.strip().lower()
    if normalized in {"yes", "y", "true", "t", "1"}:
        return True
    if normalized in {"no", "n", "false", "f", "0"}:
        return False
    raise ValueError(
        f"Invalid value for {field_name}: {value!r}. "
        "Expected yes/no (also accepts y/n, true/false, 1/0)."
    )


def parse_days(value: str) -> int:
    """Parse days since purchase as a non-negative integer."""
    raw = value.strip()
    if raw == "":
        raise ValueError("Days since purchase cannot be empty.")
    try:
        # Reject floats like "2.5" but allow "2" / "2.0".
        if "." in raw:
            num = float(raw)
            if not num.is_integer():
                raise ValueError
            days = int(num)
        else:
            days = int(raw)
    except ValueError:
        raise ValueError(
            f"Invalid days since purchase: {value!r}. Expected a non-negative whole number (e.g. 0, 3, 7)."
        ) from None
    if days < 0:
        raise ValueError(
            f"Invalid days since purchase: {days}. Must be 0 or greater."
        )
    return days


def parse_amount(value: str) -> float:
    """Parse a refund amount in INR as a non-negative number.

    Accepts formats like 1500, 1,500, 1500.50, ₹1500, INR 1500, Rs 1500.
    """
    raw = value.strip()
    if raw == "":
        raise ValueError("Refund amount cannot be empty.")
    cleaned = (
        raw.replace(",", "")
        .replace("₹", "")
        .replace("INR", "")
        .replace("inr", "")
        .replace("Rs.", "")
        .replace("rs.", "")
        .replace("Rs", "")
        .replace("rs", "")
        .strip()
    )
    try:
        amount = float(cleaned)
    except ValueError:
        raise ValueError(
            f"Invalid refund amount: {value!r}. Expected a non-negative number (e.g. 500, 1500, 1,500)."
        ) from None
    if amount < 0:
        raise ValueError(f"Invalid refund amount: {amount}. Must be 0 or greater.")
    if amount != amount:  # NaN guard (shouldn't happen via float(), but defensive)
        raise ValueError("Invalid refund amount: NaN is not allowed.")
    if amount in (float("inf"), float("-inf")):
        raise ValueError("Invalid refund amount: infinite values are not allowed.")
    return amount


def parse_payment_method(value: str) -> str:
    """Parse and normalize payment method to 'cash' or 'UPI'."""
    normalized = value.strip().lower()
    if normalized == "cash":
        return "cash"
    if normalized == "upi":
        return "UPI"
    raise ValueError(
        f"Invalid payment method: {value!r}. Expected 'cash' or 'UPI' (refund must be returned via original payment method)."
    )


def format_inr(amount: float) -> str:
    """Format an amount as INR for messages (e.g. ₹1,500 or ₹1,500.50)."""
    if amount.is_integer():
        return f"₹{int(amount):,}"
    # Show up to 2 decimal places, trimming unnecessary trailing zeros.
    return f"₹{amount:,.2f}".rstrip("0").rstrip(".")


def decide_refund(
    days_since_purchase: int,
    has_bill: bool,
    is_opened: bool,
    amount: float,
    payment_method: str,
) -> dict[str, Any]:
    """Decide a refund outcome per the Chai Corner Café SOP.

    Args:
        days_since_purchase: Whole number of days since purchase (>= 0).
        has_bill: True if the customer showed the bill.
        is_opened: True if the food/drink has been opened.
        amount: Refund amount in INR (>= 0).
        payment_method: Original payment method, normalized ('cash' or 'UPI').

    Returns:
        A dict with keys: decision, reasons, amount, payment_method, message.
    """
    if not isinstance(days_since_purchase, int) or isinstance(days_since_purchase, bool):
        raise ValueError("days_since_purchase must be an integer.")
    if days_since_purchase < 0:
        raise ValueError("days_since_purchase must be >= 0.")
    if not isinstance(has_bill, bool):
        raise ValueError("has_bill must be a boolean.")
    if not isinstance(is_opened, bool):
        raise ValueError("is_opened must be a boolean.")
    if not isinstance(amount, (int, float)) or isinstance(amount, bool):
        raise ValueError("amount must be a number.")
    amount = float(amount)
    if amount < 0 or amount != amount or amount in (float("inf"), float("-inf")):
        raise ValueError("amount must be a non-negative, finite number.")

    method = parse_payment_method(str(payment_method))

    failures: list[str] = []

    # Rule 1: within 7 days of purchase.
    if days_since_purchase > MAX_DAYS:
        failures.append(
            f"rule 1 failed: refund is allowed only within {MAX_DAYS} days of purchase "
            f"({days_since_purchase} days since purchase)."
        )

    # Rule 2: customer must show the bill.
    if not has_bill:
        failures.append("rule 2 failed: customer must show the bill.")

    # Rule 3: opened food/drink gets no refund.
    if is_opened:
        failures.append("rule 3 failed: opened food or drink is not eligible for a refund.")

    if failures:
        decision = "REJECT"
        reason_text = " ".join(failures)
        message = f"REJECT — {reason_text} No refund will be processed."
        return {
            "decision": decision,
            "reasons": failures,
            "amount": amount,
            "amount_display": format_inr(amount),
            "payment_method": method,
            "message": message,
        }

    # Rules 1-3 passed. Rule 4: above ₹1,500 needs manager approval.
    if amount > MANAGER_APPROVAL_THRESHOLD:
        decision = "ASK_MANAGER"
        reason = (
            f"rules 1-3 passed, but amount {format_inr(amount)} is above "
            f"{format_inr(MANAGER_APPROVAL_THRESHOLD)} (manager approval required)."
        )
        message = (
            f"ASK_MANAGER — {reason} "
            f"Refund method if approved: {method} (same as original payment)."
        )
        return {
            "decision": decision,
            "reasons": [reason],
            "amount": amount,
            "amount_display": format_inr(amount),
            "payment_method": method,
            "message": message,
        }

    decision = "APPROVE"
    reason = (
        f"rules 1-3 passed and amount {format_inr(amount)} is within the approval limit "
        f"(not above {format_inr(MANAGER_APPROVAL_THRESHOLD)})."
    )
    message = f"APPROVE — {reason} Refund via {method} (same as original payment)."
    return {
        "decision": decision,
        "reasons": [reason],
        "amount": amount,
        "amount_display": format_inr(amount),
        "payment_method": method,
        "message": message,
    }


def _prompt(label: str) -> str:
    """Prompt the user for input; exit cleanly on EOF/Ctrl+C."""
    try:
        return input(label)
    except (EOFError, KeyboardInterrupt):
        print("\nInput cancelled.", file=sys.stderr)
        raise SystemExit(1)


def collect_inputs(args: argparse.Namespace) -> dict[str, Any]:
    """Collect and parse inputs from CLI args, prompting for any that are missing."""
    # Days since purchase
    if args.days is not None:
        days = parse_days(str(args.days))
    else:
        days = parse_days(_prompt("Days since purchase (whole number, e.g. 3): "))

    # Bill shown?
    if args.bill is not None:
        has_bill = parse_bool(str(args.bill), "bill")
    else:
        has_bill = parse_bool(_prompt("Customer showed the bill? (yes/no): "), "bill")

    # Opened?
    if args.opened is not None:
        is_opened = parse_bool(str(args.opened), "opened")
    else:
        is_opened = parse_bool(_prompt("Food/drink has been opened? (yes/no): "), "opened")

    # Amount
    if args.amount is not None:
        amount = parse_amount(str(args.amount))
    else:
        amount = parse_amount(_prompt("Refund amount in INR (e.g. 1200): "))

    # Payment method
    if args.method is not None:
        payment_method = parse_payment_method(str(args.method))
    else:
        payment_method = parse_payment_method(
            _prompt("Original payment method (cash/UPI): ")
        )

    return {
        "days_since_purchase": days,
        "has_bill": has_bill,
        "is_opened": is_opened,
        "amount": amount,
        "payment_method": payment_method,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="refund.py",
        description=(
            "Chai Corner Café refund decision tool. "
            "Determines whether a refund is APPROVE, REJECT, or ASK_MANAGER per the SOP."
        ),
        epilog=(
            "Examples:\n"
            "  python refund.py\n"
            "  python refund.py --days 3 --bill yes --opened no --amount 500 --method cash\n"
            "  python refund.py --days 2 --bill yes --opened no --amount 1800 --method upi --json\n"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument(
        "--days",
        help="Days since purchase (whole number, >= 0). Within 7 days is eligible.",
    )
    parser.add_argument(
        "--bill",
        help="Did the customer show the bill? (yes/no).",
    )
    parser.add_argument(
        "--opened",
        help="Has the food/drink been opened? (yes/no).",
    )
    parser.add_argument(
        "--amount",
        help="Refund amount in INR (e.g. 1200, 1500, 1,500).",
    )
    parser.add_argument(
        "--method",
        help="Original payment method: cash or UPI (refund is returned the same way).",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="json_output",
        help="Output the decision as JSON.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    _configure_stdout()
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        inputs = collect_inputs(args)
        result = decide_refund(**inputs)
    except ValueError as exc:
        if args.json_output:
            print(json.dumps({"error": str(exc)}, ensure_ascii=False, indent=2))
        else:
            print(f"Error: {exc}", file=sys.stderr)
        return 2

    # Include inputs in JSON output for traceability.
    if args.json_output:
        payload = {
            "inputs": {
                "days_since_purchase": inputs["days_since_purchase"],
                "has_bill": inputs["has_bill"],
                "is_opened": inputs["is_opened"],
                "amount": result["amount"],
                "amount_display": result["amount_display"],
                "payment_method": result["payment_method"],
            },
            "decision": result["decision"],
            "reasons": result["reasons"],
            "message": result["message"],
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(result["message"])

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
