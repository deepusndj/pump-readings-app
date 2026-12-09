"""Other products: engine oil (2T, 15W40, 20W40, brake fluid) and battery water.

Not part of the balance sheet. Items and every stock movement are kept in the
settings table (same pattern as the cash entries). Stock on hand for an item =
its opening count + received - sold + count corrections.

Anyone can read the item list, enter sales, receive stock and add an item.
Prices, costs, removing items/entries and the profit report are owner-only.
"""
import datetime
import re
from typing import List, Optional

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel

import database as db
from balance import _require_owner, _check_date, _text, _now

router = APIRouter(prefix="/api/op")

GROUPS = {"oil": "Engine oil", "water": "Battery water"}
MAX_QTY = 100000
MAX_MOVES = 60000
MAX_ITEMS = 200

SEED = [
    ("oil", "Mak 4T 20W40", "1000 ml", 12), ("oil", "Mak 20W40 CF", "500 ml", 24),
    ("oil", "Mak 4T 10W30", "1000 ml", 12),
    ("oil", "Mak 2T", "20 ml", 600), ("oil", "Mak 2T", "40 ml", 300), ("oil", "Mak 2T", "60 ml", 200),
    ("oil", "Mak Brake Fluid", "100 ml", 48),
    ("water", "Battery Water", "1000 ml", 0), ("water", "Battery Water", "5000 ml", 0),
]
# The list the station first started with (replaced once by the real list above, if still untouched).
OLD_SEED = [
    ("oil", "2T Oil", "20 ml"), ("oil", "2T Oil", "40 ml"), ("oil", "2T Oil", "250 ml"),
    ("oil", "15W40", "500 ml"), ("oil", "15W40", "1000 ml"),
    ("oil", "20W40", "500 ml"), ("oil", "20W40", "1000 ml"),
    ("oil", "Brake Fluid", "100 ml"), ("oil", "Brake Fluid", "250 ml"),
]


def _seed_item(n, g, name, size, opening):
    return {"id": n, "group": g, "name": name, "size": size, "cost": 0, "price": 0, "low": 5,
            "opening": opening, "active": True, "createdAt": _now()}


def _migrate_real_list(rows) -> list:
    """One time: swap the first placeholder oils for the real list with its counted stock.
    Only when nothing was priced, counted or sold yet; otherwise just add what is missing."""
    if db.get_setting("op_seed_real", {}):
        return rows
    moved = {m.get("item") for m in _moves()}
    old = {(g, n, s) for g, n, s in OLD_SEED}
    untouched = [r for r in rows if isinstance(r, dict) and (r.get("group"), r.get("name"), r.get("size")) in old
                 and not r.get("price") and not r.get("cost") and not r.get("opening") and r["id"] not in moved]
    have = {(r.get("group"), r.get("name"), r.get("size")) for r in rows if isinstance(r, dict) and r.get("active", True)}
    drop = {r["id"] for r in untouched}
    rows = [r for r in rows if not (isinstance(r, dict) and r["id"] in drop)]
    nid = max([r["id"] for r in rows if isinstance(r, dict)] or [0])
    for g, n, s, o in SEED:
        if g == "oil" and (g, n, s) not in have:
            nid += 1
            rows.append(_seed_item(nid, g, n, s, o))
    db.set_setting("op_items", rows)
    db.set_setting("op_seed_real", {"done": True})
    return rows


def _items() -> list:
    rows = db.get_list_setting("op_items")
    if not rows:  # first use: start with the station's real product list, prices still to be set
        rows = [_seed_item(i + 1, g, n, s, o) for i, (g, n, s, o) in enumerate(SEED)]
        db.set_setting("op_items", rows)
        db.set_setting("op_seed_real", {"done": True})
    else:
        rows = _migrate_real_list(rows)
    return [r for r in rows if isinstance(r, dict)]


def _moves() -> list:
    return [m for m in db.get_list_setting("op_moves") if isinstance(m, dict)]


def _stock_map(items, moves) -> dict:
    st = {i["id"]: int(i.get("opening", 0)) for i in items}
    for m in moves:
        if m["item"] in st:
            st[m["item"]] += m["qty"] if m["kind"] in ("recv", "adj") else -m["qty"]
    return st


def _public(it, stock):
    return {"id": it["id"], "group": it["group"], "name": it["name"], "size": it["size"],
            "price": it["price"], "priceSet": it["price"] > 0, "low": it["low"],
            "stock": stock, "isLow": stock <= it["low"]}


def _qty(v, what="quantity") -> int:
    try:
        n = int(float(v))
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail=f"Enter a whole number for {what}.")
    if not (0 <= n <= MAX_QTY):
        raise HTTPException(status_code=400, detail=f"{what.capitalize()} must be between 0 and {MAX_QTY}.")
    return n


def _money(v, what) -> float:
    try:
        n = round(float(v or 0), 2)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail=f"Enter a number for {what}.")
    if not (0 <= n <= 10_000_000):
        raise HTTPException(status_code=400, detail=f"{what.capitalize()} is out of range.")
    return n


@router.get("/items")
def list_items(group: Optional[str] = None):
    items = [i for i in _items() if i.get("active", True) and (not group or i["group"] == group)]
    st = _stock_map(_items(), _moves())
    return {"items": [_public(i, st[i["id"]]) for i in items]}


class NewItem(BaseModel):
    group: str
    name: str
    size: str
    price: float = 0
    cost: float = 0
    opening: int = 0
    low: int = 5
    by: str = ""


@router.post("/items")
def add_item(body: NewItem):
    if body.group not in GROUPS:
        raise HTTPException(status_code=400, detail="Unknown group.")
    name, size = _text(body.name), _text(body.size)
    if not name or not size:
        raise HTTPException(status_code=400, detail="Enter the brand or name and the size.")
    rows = _items()
    if len(rows) >= MAX_ITEMS:
        raise HTTPException(status_code=409, detail="Too many items.")
    for r in rows:
        if r["group"] == body.group and r["name"].lower() == name.lower() and r["size"].lower() == size.lower():
            if r.get("active", True):
                raise HTTPException(status_code=409, detail="That item is already in the list.")
            r["active"] = True  # re-adding a removed item brings it back with its history
            db.set_setting("op_items", rows)
            return {"ok": True, "id": r["id"]}
    row = {"id": max([r["id"] for r in rows] + [0]) + 1, "group": body.group, "name": name, "size": size,
           "cost": _money(body.cost, "buying price"), "price": _money(body.price, "selling price"),
           "low": _qty(body.low, "the warning level"), "opening": _qty(body.opening, "stock"),
           "active": True, "createdAt": _now()}
    rows.append(row)
    db.set_setting("op_items", rows)
    return {"ok": True, "id": row["id"]}


class EditItem(BaseModel):
    name: Optional[str] = None
    size: Optional[str] = None
    price: Optional[float] = None
    cost: Optional[float] = None
    low: Optional[int] = None


@router.put("/items/{iid}")
def edit_item(iid: int, body: EditItem, x_owner_password: Optional[str] = Header(None)):
    _require_owner(x_owner_password)
    rows = _items()
    it = next((r for r in rows if r["id"] == iid), None)
    if it is None:
        raise HTTPException(status_code=404, detail="Item not found")
    if body.name is not None and _text(body.name):
        it["name"] = _text(body.name)
    if body.size is not None and _text(body.size):
        it["size"] = _text(body.size)
    if body.price is not None:
        it["price"] = _money(body.price, "selling price")
    if body.cost is not None:
        it["cost"] = _money(body.cost, "buying price")
    if body.low is not None:
        it["low"] = _qty(body.low, "the warning level")
    db.set_setting("op_items", rows)
    return {"ok": True}


class RateRow(BaseModel):
    item: int
    price: float
    cost: float = 0


class RatesBody(BaseModel):
    rates: List[RateRow]


@router.put("/rates")
def set_rates(body: RatesBody, x_owner_password: Optional[str] = Header(None)):
    """Owner: set the selling and buying price of several items at once. Entries already
    saved keep the rate they were made at; the new rate applies from now on."""
    _require_owner(x_owner_password)
    rows = _items()
    by_id = {r["id"]: r for r in rows}
    changed = 0
    for rr in body.rates:
        it = by_id.get(rr.item)
        if it is None:
            raise HTTPException(status_code=404, detail="Item not found")
        price, cost = _money(rr.price, "selling price"), _money(rr.cost, "buying price")
        if (it["price"], it["cost"]) != (price, cost):
            it["price"], it["cost"] = price, cost
            changed += 1
    db.set_setting("op_items", rows)
    return {"ok": True, "changed": changed}


@router.delete("/items/{iid}")
def remove_item(iid: int, x_owner_password: Optional[str] = Header(None)):
    """Hides the item from every screen but keeps its history."""
    _require_owner(x_owner_password)
    rows = _items()
    it = next((r for r in rows if r["id"] == iid), None)
    if it is None:
        raise HTTPException(status_code=404, detail="Item not found")
    it["active"] = False
    db.set_setting("op_items", rows)
    return {"ok": True}


class Line(BaseModel):
    item: int
    qty: Optional[int] = None
    count: Optional[int] = None


class MoveBody(BaseModel):
    date: str
    by: str = ""
    note: str = ""
    lines: List[Line]


def _record(kind: str, body: MoveBody):
    _check_date(body.date)
    by = _text(body.by)
    if not by:
        raise HTTPException(status_code=400, detail="Enter your name.")
    items = {i["id"]: i for i in _items() if i.get("active", True)}
    moves = _moves()
    stock = _stock_map(list(items.values()), moves)
    new, nid = [], max([m["id"] for m in moves] + [0]) + 1
    for ln in body.lines[:MAX_ITEMS]:
        if ln.item not in items:
            raise HTTPException(status_code=400, detail="An item in this list no longer exists. Reload and try again.")
        q = _qty(ln.qty, "quantity") if ln.qty else 0
        it = items[ln.item]
        base = dict(item=ln.item, date=body.date, by=by, note=_text(body.note), at=_now(),
                    price=it["price"], cost=it["cost"])  # the rates in force when it was entered
        if q:
            new.append(dict(id=nid, kind=kind, qty=q, **base)); nid += 1
            stock[ln.item] += q if kind == "recv" else -q
        if kind == "recv" and ln.count is not None:
            c = _qty(ln.count, "the counted stock")
            if c != stock[ln.item]:
                new.append(dict(id=nid, kind="adj", qty=c - stock[ln.item], **base)); nid += 1
    if not new:
        raise HTTPException(status_code=400, detail="Enter something to save.")
    if len(moves) + len(new) > MAX_MOVES:
        raise HTTPException(status_code=409, detail="Too many entries are stored.")
    db.set_setting("op_moves", moves + new)
    return {"ok": True, "saved": len(new)}


@router.post("/sales")
def save_sales(body: MoveBody):
    return _record("sale", body)


@router.post("/receive")
def save_receive(body: MoveBody):
    return _record("recv", body)


@router.get("/report")
def report(group: str, x_owner_password: Optional[str] = Header(None)):
    """Owner: this group's items with the last three months of sales, profit and stock received."""
    _require_owner(x_owner_password)
    if group not in GROUPS:
        raise HTTPException(status_code=400, detail="Unknown group.")
    allitems, moves = _items(), _moves()
    st = _stock_map(allitems, moves)
    today = datetime.date.today()
    months = []
    y, m = today.year, today.month
    for _ in range(3):
        months.append(f"{y:04d}-{m:02d}")
        m -= 1
        if m == 0:
            y, m = y - 1, 12
    months.reverse()
    out = []
    for it in allitems:
        if it["group"] != group or not it.get("active", True):
            continue
        sold = {k: 0 for k in months}
        recv = {k: 0 for k in months}
        value = {k: 0.0 for k in months}
        profit = {k: 0.0 for k in months}
        for mv in moves:
            if mv["item"] != it["id"]:
                continue
            k = mv["date"][:7]
            if k in sold and mv["kind"] == "sale":
                sold[k] += mv["qty"]
                pr, co = mv.get("price", it["price"]), mv.get("cost", it["cost"])
                value[k] += mv["qty"] * pr
                profit[k] += mv["qty"] * (pr - co)
            elif k in recv and mv["kind"] == "recv":
                recv[k] += mv["qty"]
        out.append({**_public(it, st[it["id"]]), "cost": it["cost"], "sold": [sold[k] for k in months],
                    "recv": [recv[k] for k in months],
                    "value": [round(value[k], 2) for k in months], "profit": [round(profit[k], 2) for k in months]})
    return {"months": months, "items": out}


@router.get("/moves")
def recent_moves(item: int, x_owner_password: Optional[str] = Header(None)):
    _require_owner(x_owner_password)
    rows = [m for m in _moves() if m["item"] == item]
    rows.sort(key=lambda m: (m["date"], m["id"]), reverse=True)
    return {"moves": rows[:40]}


@router.delete("/moves/{mid}")
def remove_move(mid: int, x_owner_password: Optional[str] = Header(None)):
    _require_owner(x_owner_password)
    rows = _moves()
    keep = [m for m in rows if m["id"] != mid]
    if len(keep) == len(rows):
        raise HTTPException(status_code=404, detail="Entry not found")
    db.set_setting("op_moves", keep)
    return {"ok": True}
