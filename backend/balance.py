"""
Manager > Balance sheet and Creditors accounts API.

Mounted by main.py under /api/bs/*. Like the Employee screens, these endpoints
need no password (the Manager card has none for now).

Data:
  balance_shifts(date, shift)  one record per date + shift (JSON of the entry form)
  creditors                    the list people pick from in the balance sheet
  settings 'bs_names'          remembered expense / staff names
  settings 'bs_test_rates'     testing-fuel rate changes: [{from, petrol?, diesel?}]
  settings 'bs_lender_online'  returns of borrowed money by UPI/online (never in a balance sheet): [{id, name, date, amount, mode, note, at}]
  settings 'bs_cr_payments'    creditor repayments by bank/UPI/online (never in a balance sheet): [{id, cid, date, amount, mode, note}]
  settings 'bs_deposits'       cash deposited to the bank: [{id, date, amount, note}]
  settings 'bs_cash_borrows'   cash borrowed by hand (not in a balance sheet): [{id, date, name, amount}]

Creditor figures (charged / paid back / owing) are always computed from the
saved Sales/income step of each shift, so they can never drift from the sheets.
"""
import math
import datetime
import os
import re
from typing import Optional

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel

import database as db
import ai_assistant

router = APIRouter(prefix="/api/bs")

SHIFTS = ("Morning", "Afternoon")
SIMPLE_FIELDS = ["float", "s_petrol", "s_diesel", "s_gas", "s_oil", "s_bw", "s_card", "s_fleet",
                 "tl_petrol", "tl_diesel", "tr_petrol", "tr_diesel", "r_borrow"]
# row-list name -> number of columns the client sends for each row
ROW_LISTS = {"osale": 2, "reps": 2, "accs": 2, "oths": 2, "borrows": 2, "rets": 2, "exps": 2, "sals": 3}
MAX_ROWS = 100
REASON_CATS = ("Counting mistake", "Change given wrongly", "Cash taken out", "Not sure", "Other")
MAX_TEXT = 80
COUNT_SLOTS = 7  # 6 note sizes + coins


def _now():
    return datetime.datetime.utcnow().isoformat() + "Z"


def _check_date(date: str) -> str:
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date or ""):
        raise HTTPException(status_code=400, detail="Date must look like 2026-12-01")
    try:
        datetime.date.fromisoformat(date)
    except ValueError:
        raise HTTPException(status_code=400, detail="That date does not exist")
    return date


def _check_shift(shift: str) -> str:
    if shift not in SHIFTS:
        raise HTTPException(status_code=400, detail="Shift must be Morning or Afternoon")
    return shift


def _num(v) -> float:
    try:
        n = float(str(v).replace(",", "").strip() or 0)
    except ValueError:
        return 0.0
    return n if n == n and abs(n) < 1e12 else 0.0


def _text(v) -> str:
    return " ".join(str(v if v is not None else "").split())[:MAX_TEXT]


def _clean_name(v) -> str:
    return _text(v)


# ---------------------------------------------------------------------------
# Shift record cleaning (never trust the client shape)
# ---------------------------------------------------------------------------

def clean_shift_data(raw: dict) -> dict:
    if not isinstance(raw, dict):
        raise HTTPException(status_code=400, detail="Bad shift data")
    f_in = raw.get("f") if isinstance(raw.get("f"), dict) else {}
    out = {"f": {k: _text(f_in.get(k, "")) for k in SIMPLE_FIELDS}}
    counts = raw.get("counts") if isinstance(raw.get("counts"), list) else []
    out["counts"] = [_text(c) for c in (counts + [""] * COUNT_SLOTS)[:COUNT_SLOTS]]
    for name, cols in ROW_LISTS.items():
        rows = raw.get(name) if isinstance(raw.get(name), list) else []
        cleaned = []
        for r in rows[:MAX_ROWS]:
            if not isinstance(r, list):
                continue
            r = (r + [""] * cols)[:cols]
            row = [_text(x) for x in r]
            if name == "sals":
                row[1] = "Advance" if row[1] == "Advance" else "Salary"
            cleaned.append(row)
        out[name] = cleaned
    rs = raw.get("reason") if isinstance(raw.get("reason"), dict) else {}
    cat = _text(rs.get("cat"))
    out["reason"] = {"cat": cat if cat in REASON_CATS else "",
                     "note": str(rs.get("note") or "").strip()[:200]}
    prog = raw.get("prog") if isinstance(raw.get("prog"), dict) else {}
    done_in = prog.get("done") if isinstance(prog.get("done"), dict) else {}

    def stage(v, hi):
        try:
            return max(1, min(hi, int(v)))
        except (TypeError, ValueError):
            return 1

    try:
        opened = max(0, min(3, int(prog.get("open", 1))))
    except (TypeError, ValueError):
        opened = 1
    out["prog"] = {
        "open": opened,
        "s1": stage(prog.get("s1"), 3),
        "s2": stage(prog.get("s2"), 3),
        "done": {k: bool(done_in.get(k)) for k in ("1", "2", "3")},
    }
    return out


def _is_done(data: dict, n: str) -> bool:
    return bool(((data.get("prog") or {}).get("done") or {}).get(n))


# ---------------------------------------------------------------------------
# Testing-fuel rates (effective-dated)
# ---------------------------------------------------------------------------

def base_sell_rates(date: str) -> dict:
    return ai_assistant.rate_for_date(date, ai_assistant.get_rates())


def effective_test_rates(date: str) -> dict:
    rates = dict(base_sell_rates(date))
    overrides = sorted(db.get_list_setting("bs_test_rates"), key=lambda o: o.get("from", ""))
    for o in overrides:
        if o.get("from", "") <= date:
            for fuel in ("petrol", "diesel"):
                if fuel in o:
                    rates[fuel] = o[fuel]
    return {"petrol": float(rates["petrol"]), "diesel": float(rates["diesel"])}


def _record_rate_overrides(date: str, data: dict):
    """If the saved testing rate differs from the rate in force on that date,
    keep the new rate from that date onward."""
    eff = effective_test_rates(date)
    changes = {}
    for fuel in ("petrol", "diesel"):
        rate = _num(data["f"].get("tr_" + fuel))
        if rate > 0 and abs(rate - eff[fuel]) > 0.004:
            changes[fuel] = round(rate, 2)
    if not changes:
        return
    overrides = [o for o in db.get_list_setting("bs_test_rates")]
    entry = next((o for o in overrides if o.get("from") == date), None)
    if entry is None:
        entry = {"from": date}
        overrides.append(entry)
    entry.update(changes)
    overrides.sort(key=lambda o: o.get("from", ""))
    db.set_setting("bs_test_rates", overrides)


# ---------------------------------------------------------------------------
# Config / names
# ---------------------------------------------------------------------------

@router.get("/config")
def config(exclude_date: str = "", exclude_shift: str = ""):
    names = db.get_setting("bs_names", {"exp": [], "staff": []})
    skip = (exclude_date, exclude_shift) if exclude_date and exclude_shift else None
    return {
        "lenders": [{"name": b["name"], "owing": b["owing"]} for b in _build_borrowings(skip)],
        "creditors": db.bs_list_creditors(),
        "expenseNames": sorted(names.get("exp", []), key=str.lower),
        "staffNames": sorted(names.get("staff", []), key=str.lower),
    }


class NameBody(BaseModel):
    kind: str
    name: str


@router.post("/names")
def remember_name(body: NameBody):
    if body.kind not in ("exp", "staff"):
        raise HTTPException(status_code=400, detail="kind must be exp or staff")
    name = _clean_name(body.name)
    if not name:
        raise HTTPException(status_code=400, detail="Name is empty")
    names = db.get_setting("bs_names", {"exp": [], "staff": []})
    lst = names.setdefault(body.kind, [])
    if not any(n.lower() == name.lower() for n in lst):
        lst.append(name)
        db.set_setting("bs_names", names)
    return {"expenseNames": sorted(names.get("exp", []), key=str.lower),
            "staffNames": sorted(names.get("staff", []), key=str.lower)}


@router.get("/rates/{date}")
def test_rates(date: str):
    _check_date(date)
    return effective_test_rates(date)


# ---------------------------------------------------------------------------
# Shift records
# ---------------------------------------------------------------------------

class ShiftBody(BaseModel):
    data: dict


@router.get("/shift/{date}/{shift}")
def get_shift(date: str, shift: str):
    _check_date(date)
    _check_shift(shift)
    rec = db.bs_get_shift(date, shift)
    return rec or {"date": date, "shift": shift, "data": None, "updatedAt": None}


@router.put("/shift/{date}/{shift}")
def put_shift(date: str, shift: str, body: ShiftBody):
    _check_date(date)
    _check_shift(shift)
    data = clean_shift_data(body.data)
    if _is_done(data, "2"):
        _record_rate_overrides(date, data)
    if _is_done(data, "1"):
        _remember_lenders(data)
    updated = _now()
    db.bs_put_shift(date, shift, data, updated)
    return {"date": date, "shift": shift, "updatedAt": updated}


@router.delete("/shift/{date}/{shift}")
def delete_shift(date: str, shift: str):
    _check_date(date)
    _check_shift(shift)
    db.bs_delete_shift(date, shift)
    return {"ok": True}


def _fuel_value(data: dict) -> float:
    """Petrol + diesel sales + testing fuel value of one saved shift."""
    f = data["f"]
    test = sum(_num(f.get("tl_" + k)) * _num(f.get("tr_" + k)) for k in ("petrol", "diesel"))
    return _num(f.get("s_petrol")) + _num(f.get("s_diesel")) + test


@router.get("/day/{date}")
def day_summary(date: str):
    """The day's pump-meter value (from the Readings) and what each shift's
    saved sheet says, for the meter check on the balance sheet."""
    _check_date(date)
    reading = db.get_reading(date)
    meter = None
    if reading:
        litres = {"petrol": 0.0, "diesel": 0.0}
        for fuel in litres:
            litres[fuel] = float((reading.get("totals") or {}).get(fuel) or 0)
        for pid, p in (reading.get("pumps") or {}).items():
            fuel = "petrol" if str(pid).startswith("petrol") else "diesel" if str(pid).startswith("diesel") else None
            if fuel and isinstance(p, dict):
                litres[fuel] += max(0.0, _num(p.get("test")))
        rate = base_sell_rates(date)
        meter = {"litres": litres, "value": round(litres["petrol"] * rate["petrol"] + litres["diesel"] * rate["diesel"], 2)}
    shifts = {}
    for s in SHIFTS:
        rec = db.bs_get_shift(date, s)
        d = rec["data"] if rec else None
        ready = bool(d and _is_done(d, "1") and _is_done(d, "2"))
        shifts[s] = {"ready": ready, "fuel": round(_fuel_value(d), 2) if ready else 0}
    return {"date": date, "meter": meter, "shifts": shifts}


# ---------------------------------------------------------------------------
# Creditors accounts
# ---------------------------------------------------------------------------

def _build_ledgers():
    creditors = db.bs_list_creditors()
    by_key = {c["name"].lower(): {"id": c["id"], "name": c["name"], "opening": c["opening"],
                                  "entries": [], "given": 0.0, "paid": 0.0} for c in creditors}
    for rec in db.bs_list_shifts():
        d = rec["data"]
        if not _is_done(d, "1"):
            continue
        for rows, typ in ((d.get("accs", []), "charge"), (d.get("reps", []), "repay")):
            for r in rows:
                c = by_key.get(_clean_name(r[0]).lower())
                amt = _num(r[1])
                if c is not None and amt > 0:
                    c["entries"].append({"date": rec["date"], "shift": rec["shift"], "type": typ, "amount": round(amt, 2)})
    by_id = {c["id"]: c for c in by_key.values()}
    for pay in _cr_payments():
        c = by_id.get(pay.get("cid"))
        if c is not None and _num(pay.get("amount")) > 0:
            c["entries"].append({"date": pay["date"], "shift": pay.get("mode") or "Bank", "type": "repay",
                                 "amount": round(_num(pay["amount"]), 2), "payId": pay["id"], "note": pay.get("note", "")})
    out = []
    for c in by_key.values():
        c["entries"].sort(key=lambda e: (e["date"], e["shift"]))
        for e in c["entries"]:
            if e["type"] == "charge":
                c["given"] += e["amount"]
            else:
                c["paid"] += e["amount"]
        c["given"] = round(c["given"], 2)
        c["paid"] = round(c["paid"], 2)
        c["owing"] = round(c["opening"] + c["given"] - c["paid"], 2)
        c["canRemove"] = len(c["entries"]) == 0
        out.append(c)
    out.sort(key=lambda c: (-c["owing"], c["name"].lower()))
    return out


CR_MODES = ("Bank transfer", "UPI", "Online", "Cheque", "Other")


def _cr_payments() -> list:
    v = db.get_list_setting("bs_cr_payments")
    return [p for p in v if isinstance(p, dict)] if isinstance(v, list) else []


class CrPaymentBody(BaseModel):
    date: str
    amount: float
    mode: str = "Bank transfer"
    note: str = ""


@router.post("/creditors/{cid}/payment")
def add_cr_payment(cid: int, body: CrPaymentBody):
    """A repayment that did not come in as cash (bank, UPI, online). It only
    reduces what the creditor owes; it never reaches a balance sheet."""
    if not any(c["id"] == cid for c in db.bs_list_creditors()):
        raise HTTPException(status_code=404, detail="Creditor not found")
    amount = round(_num(body.amount), 2)
    if not (0 < amount <= 1e9):
        raise HTTPException(status_code=400, detail="Enter the amount repaid.")
    mode = body.mode if body.mode in CR_MODES else "Bank transfer"
    rows = _cr_payments()
    if len(rows) >= 5000:
        raise HTTPException(status_code=409, detail="Too many repayments are stored.")
    row = {"id": max([int(r.get("id", 0)) for r in rows] + [0]) + 1, "cid": cid, "date": _check_date(body.date),
           "amount": amount, "mode": mode, "note": _text(body.note), "at": _now()}
    rows.append(row)
    db.set_setting("bs_cr_payments", rows)
    return {"ok": True, "id": row["id"]}


@router.delete("/creditors/payment/{pid}")
def remove_cr_payment(pid: int):
    rows = _cr_payments()
    keep = [r for r in rows if r.get("id") != pid]
    if len(keep) == len(rows):
        raise HTTPException(status_code=404, detail="Repayment not found")
    db.set_setting("bs_cr_payments", keep)
    return {"ok": True}


@router.get("/creditors")
def creditors_accounts():
    return {"creditors": _build_ledgers()}



# ---------------------------------------------------------------------------
# Borrowings: money borrowed (Sales/income step) and returned, per lender
# ---------------------------------------------------------------------------

def _remember_lenders(data: dict):
    """Keep every lender's name once a saved Sales/income step uses it, so it is
    offered in the drop-downs even if the shift is changed or cleared later."""
    known = db.get_setting("bs_lenders", [])
    known = known if isinstance(known, list) else []
    have = {str(n).lower() for n in known}
    added = False
    for r in data.get("borrows", []):
        name = _clean_name(r[0])
        if name and _num(r[1]) > 0 and name.lower() not in have:
            known.append(name)
            have.add(name.lower())
            added = True
    if added:
        db.set_setting("bs_lenders", known)


def _build_borrowings(skip=None):
    """skip = (date, shift) of a shift to leave out, used while that shift is being edited."""
    known = db.get_setting("bs_lenders", [])
    by_key = {}

    def lender(name):
        name = _clean_name(name)
        if not name:
            return None
        return by_key.setdefault(name.lower(), {"name": name, "entries": [], "borrowed": 0.0, "returned": 0.0})

    for n in (known if isinstance(known, list) else []):
        lender(n)
    for rec in db.bs_list_shifts():
        if skip and (rec["date"], rec["shift"]) == skip:
            continue
        d = rec["data"]
        if not _is_done(d, "1"):
            continue
        for rows, typ in ((d.get("borrows", []), "in"), (d.get("rets", []), "out")):
            for r in rows:
                amt = _num(r[1])
                c = lender(r[0])
                if c is not None and amt > 0:
                    c["entries"].append({"date": rec["date"], "shift": rec["shift"], "type": typ, "amount": round(amt, 2)})
    for b in _cash_borrows():
        c = lender(b["name"])
        if c is not None:
            c["entries"].append({"date": b["date"], "shift": CASH_LABEL, "type": "in", "amount": round(b["amount"], 2)})
    for r in _lender_online():
        c = lender(r["name"])
        if c is not None:
            c["entries"].append({"date": r["date"], "shift": r.get("mode", "UPI"), "type": "out", "amount": round(r["amount"], 2),
                                 "online": True, "payId": r["id"], "note": r.get("note", ""), "canRemove": _can_remove(r)})
    out = []
    for c in by_key.values():
        c["entries"].sort(key=lambda e: (e["date"], 0 if e["shift"] == "Morning" else 1, 0 if e["type"] == "in" else 1))
        for e in c["entries"]:
            if e["type"] == "in":
                c["borrowed"] += e["amount"]
            else:
                c["returned"] += e["amount"]
        c["borrowed"] = round(c["borrowed"], 2)
        c["returned"] = round(c["returned"], 2)
        c["owing"] = round(c["borrowed"] - c["returned"], 2)
        out.append(c)
    out.sort(key=lambda c: (-c["owing"], c["name"].lower()))
    return out


def _lender_online() -> list:
    return [r for r in _list_setting("bs_lender_online") if isinstance(r, dict)]


ONLINE_MODES = ("UPI", "Online banking", "Bank transfer", "Other")


class LenderOnlineBody(BaseModel):
    name: str
    date: str
    amount: float
    mode: str = "UPI"
    note: str = ""


@router.post("/cash/lender-online")
def add_lender_online(body: LenderOnlineBody):
    """Money returned to a lender by UPI / online (not cash). It only reduces what is
    owed to that lender; it never reaches a balance sheet or the cash in hand."""
    name = _clean_name(body.name)
    lender = next((b for b in _build_borrowings() if b["name"].lower() == name.lower()), None) if name else None
    if lender is None:
        raise HTTPException(status_code=404, detail="Lender not found")
    amount = _amount(body.amount)
    if amount > lender["owing"] + 0.004:
        raise HTTPException(status_code=400, detail=f"That is more than the {lender['owing']:.2f} still owed to {lender['name']}.")
    rows = _lender_online()
    if len(rows) >= MAX_CASH_ENTRIES:
        raise HTTPException(status_code=409, detail="Too many online returns are stored.")
    row = {"id": _next_id(rows), "name": lender["name"], "date": _check_date(body.date), "amount": amount,
           "mode": body.mode if body.mode in ONLINE_MODES else "UPI", "note": _text(body.note), "at": _now()}
    rows.append(row)
    db.set_setting("bs_lender_online", rows)
    return {"ok": True, "id": row["id"]}


@router.get("/borrowings")
def borrowings():
    return {"lenders": _build_borrowings()}


class CreditorBody(BaseModel):
    name: str
    opening: float = 0


@router.post("/creditors")
def add_creditor(body: CreditorBody):
    name = _clean_name(body.name)
    if not name:
        raise HTTPException(status_code=400, detail="Enter the creditor's name.")
    opening = max(0.0, _num(body.opening))
    created = db.bs_add_creditor(name, opening)
    if created is None:
        raise HTTPException(status_code=409, detail="This creditor is already in the list.")
    return created


class OpeningBody(BaseModel):
    opening: float


@router.put("/creditors/{cid}/opening")
def set_opening(cid: int, body: OpeningBody):
    if not any(c["id"] == cid for c in db.bs_list_creditors()):
        raise HTTPException(status_code=404, detail="Creditor not found")
    db.bs_set_creditor_opening(cid, max(0.0, _num(body.opening)))
    return {"ok": True}


@router.delete("/creditors/{cid}")
def remove_creditor(cid: int):
    ledger = next((c for c in _build_ledgers() if c["id"] == cid), None)
    if ledger is None:
        raise HTTPException(status_code=404, detail="Creditor not found")
    if ledger["entries"]:
        raise HTTPException(status_code=409, detail="This creditor has saved entries and cannot be removed.")
    db.bs_delete_creditor(cid)
    return {"ok": True}


# ---------------------------------------------------------------------------
# Cash management
#   Managers can record a bank deposit or cash borrowed by hand, and see the
#   entries they made. The figures (cash received, balance in hand, movements)
#   and removing entries need the owner password.
# ---------------------------------------------------------------------------

CASH_LABEL = "Cash mgmt"
DENOMS = (500, 200, 100, 50, 20, 10)
MAX_CASH_ENTRIES = 5000
MAX_AMOUNT = 1e9


def _require_owner(x_owner_password: Optional[str]):
    if not x_owner_password or x_owner_password != os.environ.get("OWNER_PASSWORD", "changeme"):
        raise HTTPException(status_code=401, detail="Invalid owner password")


def _list_setting(key: str) -> list:
    v = db.get_list_setting(key)
    return v if isinstance(v, list) else []


def _deposits() -> list:
    return [d for d in _list_setting("bs_deposits") if isinstance(d, dict)]


def _cash_borrows() -> list:
    return [b for b in _list_setting("bs_cash_borrows") if isinstance(b, dict)]


def _next_id(rows: list) -> int:
    return max([int(r.get("id", 0)) for r in rows] + [0]) + 1


def _counted(data: dict) -> float:
    counts = data.get("counts") or []
    total = 0.0
    for i, d in enumerate(DENOMS):
        total += max(0, int(_num(counts[i]))) * d if i < len(counts) else 0
    if len(counts) > len(DENOMS):
        total += max(0.0, _num(counts[len(DENOMS)]))
    return total


def _amount(v) -> float:
    a = round(_num(v), 2)
    if not (0 < a <= MAX_AMOUNT):
        raise HTTPException(status_code=400, detail="Enter an amount above zero.")
    return a


class DepositBody(BaseModel):
    date: str
    amount: float
    note: str = ""


class CashBorrowBody(BaseModel):
    date: str
    name: str
    amount: float


@router.post("/cash/deposit")
def add_deposit(body: DepositBody):
    rows = _deposits()
    if len(rows) >= MAX_CASH_ENTRIES:
        raise HTTPException(status_code=409, detail="Too many deposits are stored.")
    row = {"id": _next_id(rows), "date": _check_date(body.date), "amount": _amount(body.amount),
           "note": _text(body.note), "at": _now()}
    rows.append(row)
    db.set_setting("bs_deposits", rows)
    return {"ok": True, "id": row["id"]}


@router.post("/cash/borrow")
def add_cash_borrow(body: CashBorrowBody):
    rows = _cash_borrows()
    if len(rows) >= MAX_CASH_ENTRIES:
        raise HTTPException(status_code=409, detail="Too many borrowed-cash entries are stored.")
    name = _clean_name(body.name)
    if not name:
        raise HTTPException(status_code=400, detail="Enter who it is from.")
    row = {"id": _next_id(rows), "date": _check_date(body.date), "name": name,
           "amount": _amount(body.amount), "at": _now()}
    rows.append(row)
    db.set_setting("bs_cash_borrows", rows)
    known = _list_setting("bs_lenders")
    if name.lower() not in {str(n).lower() for n in known}:
        known.append(name)
        db.set_setting("bs_lenders", known)
    return {"ok": True, "id": row["id"]}


REMOVE_WINDOW_HOURS = 24


def _can_remove(row: dict) -> bool:
    """A manager may take back an entry only within a day of entering it."""
    try:
        at = datetime.datetime.fromisoformat(str(row.get("at", "")).rstrip("Z"))
    except ValueError:
        return False
    return (datetime.datetime.utcnow() - at) < datetime.timedelta(hours=REMOVE_WINDOW_HOURS)


@router.get("/cash/entries")
def cash_entries():
    """What the manager sees: the deposits and borrowed cash entered, no balances."""
    out = [{"kind": "deposit", "id": d["id"], "date": d["date"], "amount": d["amount"], "note": d.get("note", ""),
            "canRemove": _can_remove(d)} for d in _deposits()]
    out += [{"kind": "borrow", "id": b["id"], "date": b["date"], "amount": b["amount"], "name": b["name"],
             "canRemove": _can_remove(b)} for b in _cash_borrows()]
    out.sort(key=lambda e: (e["date"], e["id"]), reverse=True)
    return {"entries": out}


@router.get("/cash/summary")
def cash_summary(x_owner_password: Optional[str] = Header(None)):
    _require_owner(x_owner_password)
    events = []
    borrowed_in_sheets = 0.0
    for rec in db.bs_list_shifts():
        d = rec["data"]
        if not _is_done(d, "3"):
            continue
        counted = round(_counted(d), 2)
        fl = round(max(0.0, _num((d.get("f") or {}).get("float"))), 2)
        if _is_done(d, "1"):
            borrowed_in_sheets += sum(_num(r[1]) for r in d.get("borrows", []) if _num(r[1]) > 0)
        events.append({"kind": "shift", "date": rec["date"], "shift": rec["shift"], "rank": 0 if rec["shift"] == "Morning" else 1,
                       "counted": counted, "float": fl, "amount": round(counted - fl, 2)})
    for b in _cash_borrows():
        events.append({"kind": "borrow", "id": b["id"], "date": b["date"], "rank": 2, "name": b["name"], "amount": b["amount"]})
    for x in _deposits():
        events.append({"kind": "deposit", "id": x["id"], "date": x["date"], "rank": 3, "note": x.get("note", ""), "amount": x["amount"]})
    events.sort(key=lambda e: (e["date"], e["rank"], e.get("id", 0)))
    run = received = deposited = borrowed_cash = 0.0
    for e in events:
        if e["kind"] == "deposit":
            deposited += e["amount"]
            run -= e["amount"]
        else:
            received += e["amount"]
            if e["kind"] == "borrow":
                borrowed_cash += e["amount"]
            run += e["amount"]
        e["balance"] = round(run, 2)
        e.pop("rank", None)
    events.reverse()
    return {"received": round(received, 2), "deposited": round(deposited, 2), "inHand": round(received - deposited, 2),
            "borrowedInSheets": round(borrowed_in_sheets, 2), "borrowedCash": round(borrowed_cash, 2), "movements": events}


def _shift_difference(d: dict) -> float:
    """Counted cash minus the cash that should be in hand, exactly as the balance sheet's Result
    shows it (sales - card/UPI/creditors/fleet - expenses - testing fuel - salary + money received
    - returned loans + opening float)."""
    f = d.get("f") or {}

    def col(name, i):
        return sum(_num(r[i]) for r in d.get(name, []) if isinstance(r, list) and len(r) > i)
    sales = sum(_num(f.get(k)) for k in ("s_petrol", "s_diesel", "s_gas", "s_oil", "s_bw")) + col("osale", 1)
    not_cash = _num(f.get("s_card")) + col("accs", 1) + _num(f.get("s_fleet"))
    test = sum(_num(f.get("tl_" + k)) * _num(f.get("tr_" + k)) for k in ("petrol", "diesel"))
    borrowed = col("borrows", 1)
    if not d.get("borrows"):
        borrowed = _num(f.get("r_borrow"))
    recv = col("oths", 1) + col("reps", 1) + borrowed
    expected = (sales - not_cash - col("exps", 1) - test - col("sals", 2) + recv - col("rets", 1)
                + _num(f.get("float")))
    counted = _counted(d)
    return round(counted - expected, 2)


@router.get("/cash/days")
def cash_days(x_owner_password: Optional[str] = Header(None)):
    """Owner view of the balance sheet: for each day, how much cash was short (negative) or
    in excess (positive) per shift, and for the day. Only shifts with all three steps done."""
    _require_owner(x_owner_password)
    by_date = {}
    reasons = {}
    for rec in db.bs_list_shifts():
        d = rec["data"]
        if not (_is_done(d, "1") and _is_done(d, "2") and _is_done(d, "3")):
            continue
        by_date.setdefault(rec["date"], {})[rec["shift"]] = _shift_difference(d)
        rs = d.get("reason") or {}
        reasons.setdefault(rec["date"], {})[rec["shift"]] = {"cat": rs.get("cat", ""), "note": rs.get("note", "")}
    days = []
    for date in sorted(by_date, reverse=True):
        m, a = by_date[date].get("Morning"), by_date[date].get("Afternoon")
        days.append({"date": date, "morning": m, "afternoon": a, "diff": round((m or 0) + (a or 0), 2),
                     "reasonMorning": reasons[date].get("Morning"), "reasonAfternoon": reasons[date].get("Afternoon")})
    return {"days": days}


def _log_removed(kind: str, row: dict, by: str):
    log = [x for x in _list_setting("bs_cash_removed") if isinstance(x, dict)]
    log.append({"kind": kind, "date": row.get("date"), "amount": row.get("amount"),
                "who": row.get("name") or row.get("note") or "", "enteredAt": row.get("at", ""),
                "removedAt": _now(), "by": by})
    db.set_setting("bs_cash_removed", log[-500:])


def _remove_cash(setting: str, kind: str, rid: int, owner_pw: Optional[str]):
    rows = [r for r in _list_setting(setting) if isinstance(r, dict)]
    row = next((r for r in rows if r.get("id") == rid), None)
    if row is None:
        raise HTTPException(status_code=404, detail="Entry not found")
    if owner_pw:
        _require_owner(owner_pw)
        by = "Owner"
    else:
        if not _can_remove(row):
            raise HTTPException(status_code=403, detail="This entry is more than a day old. Ask the owner to remove it.")
        by = "Manager"
    db.set_setting(setting, [r for r in rows if r.get("id") != rid])
    _log_removed(kind, row, by)
    return {"ok": True}


@router.delete("/cash/deposit/{rid}")
def remove_deposit(rid: int, x_owner_password: Optional[str] = Header(None)):
    return _remove_cash("bs_deposits", "deposit", rid, x_owner_password)


@router.delete("/cash/borrow/{rid}")
def remove_cash_borrow(rid: int, x_owner_password: Optional[str] = Header(None)):
    return _remove_cash("bs_cash_borrows", "borrow", rid, x_owner_password)


@router.delete("/cash/lender-online/{rid}")
def remove_lender_online(rid: int, x_owner_password: Optional[str] = Header(None)):
    return _remove_cash("bs_lender_online", "online return", rid, x_owner_password)


@router.get("/cash/removed")
def cash_removed(x_owner_password: Optional[str] = Header(None)):
    _require_owner(x_owner_password)
    return {"removed": list(reversed([x for x in _list_setting("bs_cash_removed") if isinstance(x, dict)]))}


@router.get("/daily/{month}")
def daily_report(month: str, x_owner_password: Optional[str] = Header(None)):
    """Owner's one-line-per-day report for a month (YYYY-MM)."""
    _require_owner(x_owner_password)
    if not re.fullmatch(r"\d{4}-\d{2}", month or ""):
        raise HTTPException(status_code=400, detail="Month must look like 2026-12")
    lo, hi = month + "-01", month + "-31"
    days = {}

    def day(d):
        return days.setdefault(d, {"date": d, "litres": None, "sales": 0.0, "costs": 0.0, "costItems": 0,
                                   "stock": False, "deposits": 0.0, "morning": None, "afternoon": None,
                                   "reasons": []})
    for r in db.list_readings(lo, hi):
        t = r.get("totals") or {}
        day(r["date"])["litres"] = {"petrol": round(float(t.get("petrol") or 0), 2),
                                    "diesel": round(float(t.get("diesel") or 0), 2)}
    for rec in db.bs_list_shifts():
        if not (lo <= rec["date"] <= hi):
            continue
        d = rec["data"]
        e = day(rec["date"])
        if _is_done(d, "1") and _is_done(d, "2"):
            f = d.get("f") or {}
            e["sales"] += sum(_num(f.get(k)) for k in ("s_petrol", "s_diesel", "s_gas", "s_oil", "s_bw")) \
                + sum(_num(r[1]) for r in d.get("osale", []) if isinstance(r, list) and len(r) > 1)
        if _is_done(d, "1") and _is_done(d, "2") and _is_done(d, "3"):
            diff = _shift_difference(d)
            e["morning" if rec["shift"] == "Morning" else "afternoon"] = diff
            rs = d.get("reason") or {}
            if abs(diff) >= 0.5:
                e["reasons"].append({"shift": rec["shift"], "diff": diff, "cat": rs.get("cat", ""), "note": rs.get("note", "")})
    for c in db.list_costs(lo, hi):
        e = day(c["date"])
        items = c.get("items") or []
        e["costs"] = round(sum(_num(i.get("amount")) for i in items), 2)
        e["costItems"] = len(items)
    for s_ in db.list_stock(lo, hi):
        day(s_["date"])["stock"] = True
    for x in _deposits():
        if lo <= x["date"] <= hi:
            day(x["date"])["deposits"] += _num(x["amount"])
    out = []
    for d in sorted(days, reverse=True):
        e = days[d]
        e["sales"] = round(e["sales"], 2)
        e["deposits"] = round(e["deposits"], 2)
        parts = [v for v in (e["morning"], e["afternoon"]) if v is not None]
        e["diff"] = round(sum(parts), 2) if parts else None
        out.append(e)
    return {"month": month, "days": out}
