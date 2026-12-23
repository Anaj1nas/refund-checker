# AGENTS.md — `refund.py` (legacy notes)

> **Update (2026-12-21):** This repository has been upgraded into a Node.js / React Ink
> AI assistant with genuine SSE streaming. The current instruction set is `CLAUDE.md`.
> The actual SOP PDF says the manager-approval threshold is **₹500**, not ₹1,500;
> `refund.py` has been corrected accordingly. Where older text below says ₹1,500,
> read ₹500. The PDF remains the source of truth.

## Project overview
- **Project:** Chai Corner Café — Customer Refund Decision Tool
- **Deliverable:** a single Python file, `refund.py` (no other source files required).
- **Purpose:** determine whether a customer refund should be **Approved**, **Rejected**, or **Sent to manager** based on the café refund SOP.
- **Source of truth:** `Cafe refund SOP (1).pdf` in this folder. If this document and code ever disagree, follow the SOP and update this file/code to match.

## SOP (source of truth)
> **Chai Corner Café — Standard Operating Procedure: Customer Refunds**
>
> **Purpose**  
> This SOP tells staff when a customer gets a refund.
>
> **Refund rules**
> 1. A refund is allowed only within 7 days of purchase.
> 2. The customer must show the bill.
> 3. Food or drink that has been opened gets no refund.
> 4. Refunds above ₹1,500 need manager approval.
>
> **Decision**
> - If any of rules 1 to 3 fails: **Reject**.
> - If rules 1 to 3 pass and the amount is above ₹1,500: **Ask manager**.
> - Otherwise: **Approve**.
>
> Refunds are paid back the same way the customer paid (cash or UPI).

*Note:* The PDF text extracts the currency symbol imperfectly; the threshold is **₹1,500 (1500 INR)**.

## Decision logic (must match SOP exactly)
Evaluate in this order:

1. **Reject** if any of these is true:
   - Purchase is **not** within 7 days of purchase (rule 1 fails).
   - Customer does **not** show the bill (rule 2 fails).
   - Food or drink **has been opened** (rule 3 fails).
2. **Ask manager** if rules 1–3 all pass **and** refund amount is **above ₹1,500** (rule 4 applies).
3. **Approve** otherwise (rules 1–3 pass and amount is **not** above ₹1,500).

### Rule clarifications (apply consistently; do not contradict SOP)
- **Within 7 days of purchase:** treat as `days_since_purchase <= 7` (day of purchase = day 0). The 7th day after purchase is eligible; the 8th day is not.
- **Amount threshold:** “above ₹1,500” means `amount > 1500`. An amount of exactly ₹1,500 does **not** require manager approval (it is approved when rules 1–3 pass).
- **Opened:** if the item is opened, refund is not allowed. Unopened/sealed items may be eligible (subject to other rules).
- **Bill required:** no bill = reject, regardless of other conditions.
- **Payment method:** refunds are returned via the **original payment method only** (`cash` or `UPI`). Do not offer a different method.

## Program contract (`refund.py`)

### Inputs
The program must collect/accept these fields (CLI args, interactive prompts, or a function API — pick one clear interface and document it in the script docstring):
- `days_since_purchase` — integer number of days since purchase (>= 0).
- `has_bill` — whether the customer showed the bill (yes/no).
- `is_opened` — whether the food/drink has been opened (yes/no).
- `amount` — refund amount in INR (number, e.g. `1200` or `1500`).
- `payment_method` — `cash` or `upi` (case-insensitive input is fine; normalize for display).

### Output
Print/return a clear decision and reason, including:
- Decision: `APPROVE`, `REJECT`, or `ASK_MANAGER`.
- Reason: which rule(s) caused the outcome.
- When approved or sent to manager: state refund method = same as original (`cash`/`UPI`).
- When rejected: do not process refund.

Example outputs (format may vary, content must be unambiguous):
- `REJECT — rule 2 failed: customer must show the bill.`
- `REJECT — rule 1 failed: refund requested after 7 days (10 days).`
- `ASK_MANAGER — rules 1-3 passed, but amount ₹1,800 is above ₹1,500 (manager approval required). Refund method if approved: UPI.`
- `APPROVE — rules 1-3 passed and amount ₹1,200 is within approval limit. Refund via cash.`

## Implementation guidance
- Keep it **single-file** (`refund.py`) with standard library only (no external dependencies).
- Structure for clarity and testability:
  - a pure decision function, e.g. `decide_refund(days_since_purchase, has_bill, is_opened, amount, payment_method) -> dict/result`.
  - a `main()`/CLI entry point guarded by `if __name__ == "__main__":`.
- Validate inputs (non-negative days, non-negative numeric amount, payment method is cash/upi). On invalid input, show a clear error and exit non-zero (do not guess a decision).
- Do not add rules not present in the SOP (no receipt-number checks, no item categories beyond opened food/drink, no partial refunds, etc.).

## Manual test cases
| days | bill | opened | amount | method | expected |
|---:|:---:|:---:|---:|:---:|---|
| 3 | yes | no | 500 | cash | APPROVE |
| 7 | yes | no | 1500 | upi | APPROVE (within 7 days; exactly 1500 not above 1500) |
| 2 | yes | no | 1501 | cash | ASK_MANAGER |
| 8 | yes | no | 500 | cash | REJECT (rule 1) |
| 2 | no | no | 500 | upi | REJECT (rule 2) |
| 2 | yes | yes | 500 | cash | REJECT (rule 3) |
| 10 | no | yes | 2000 | upi | REJECT (rules 1-3 fail; report the failing rule(s)) |

## Definition of done
- `refund.py` exists as the only required source file and runs on Python 3.
- Decisions match the SOP and the table above.
- Output clearly states the decision, reason, and refund method when applicable.
- No extra business rules beyond the SOP.
