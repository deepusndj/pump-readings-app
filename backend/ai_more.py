"""More tools for the in-app AI assistant (Friday): the cash balance sheet and Other products
(engine oil, battery water). Same rules as the original tools:
  - READ tools run straight away and can't change anything.
  - WRITE tools are only paused for the owner's Confirm card and run after Confirm.
Cash balance sheet entries (shifts, deposits, borrowed cash) stay read-only: they are the
managers' own records, so the assistant explains them but does not enter or remove them.
"""
import datetime
import json
import os

from fastapi import HTTPException

import database as db


def _mods():
    # imported on first use: balance imports ai_assistant, which imports this module
    import balance
    import products
    return balance, products

BY = "AI Assistant"


def _pw():
    return os.environ.get("OWNER_PASSWORD", "changeme")


def _schema(properties, required=None):
    return {"type": "OBJECT", "properties": properties, **({"required": required} if required else {})}


def _s(desc=None, enum=None):
    d = {"type": "STRING"}
    if desc:
        d["description"] = desc
    if enum:
        d["enum"] = enum
    return d


def _n(desc=None):
    d = {"type": "NUMBER"}
    if desc:
        d["description"] = desc
    return d


READ_DECLS = [
    {"name": "get_other_products",
     "description": "Engine oil and battery water: every item with id, name, size, selling price, buying price, stock on hand, low-stock flag, and the last three months of units sold, stock received, sales value and profit. Call this first whenever the owner asks about oil or battery water, or before changing one of those items (you need the item id).",
     "parameters": _schema({"group": _s("Leave out for both", ["oil", "water"])})},
    {"name": "get_other_product_history",
     "description": "The most recent stock entries (sales, stock received, count corrections) for one oil/battery-water item, newest first.",
     "parameters": _schema({"item": _n("Item id from get_other_products")}, ["item"])},
    {"name": "get_cash_summary",
     "description": "Cash balance sheet: total cash received, deposited, borrowed, cash in hand now, and the latest movements (shift cash counts, deposits, borrowed cash) with the running balance.",
     "parameters": _schema({})},
    {"name": "get_cash_days",
     "description": "For each day on the balance sheet: cash short (negative) or in excess (positive) for the morning shift, afternoon shift and whole day, plus the reason the staff gave. Newest first.",
     "parameters": _schema({"days": _n("How many days back, default 31, max 120")})},
    {"name": "get_daily_report",
     "description": "The owner's Daily report for one month: per day petrol/diesel litres, sales, costs, whether stock was entered, bank deposits, cash short/excess and reasons.",
     "parameters": _schema({"month": _s("YYYY-MM")}, ["month"])},
    {"name": "get_cash_entries",
     "description": "Cash deposits and borrowed-cash entries made on the balance sheet, plus the log of entries that were removed (who removed what and when).",
     "parameters": _schema({})},
    {"name": "get_shift_sheet",
     "description": "One shift's full balance sheet as saved (sales, card/UPI, creditors, expenses, salaries, cash count, reason for any difference).",
     "parameters": _schema({"date": _s("YYYY-MM-DD"), "shift": _s(None, ["Morning", "Afternoon"])}, ["date", "shift"])},
    {"name": "get_day_balance",
     "description": "For one date: the pump-meter value from the Readings and whether each shift's sheet is ready, for the meter check.",
     "parameters": _schema({"date": _s("YYYY-MM-DD")}, ["date"])},
    {"name": "get_creditors_and_borrowings",
     "description": "Creditor accounts (credit customers: balance and payments) and money borrowed from lenders and returned.",
     "parameters": _schema({})},
]

WRITE_DECLS = [
    {"name": "record_other_sale",
     "description": "Record units sold of one engine oil / battery water item on a date. Needs the item id from get_other_products. Requires owner confirmation.",
     "parameters": _schema({"date": _s("YYYY-MM-DD"), "item": _n("Item id"), "qty": _n("Units sold (whole number)")}, ["date", "item", "qty"])},
    {"name": "receive_other_stock",
     "description": "Record units of one engine oil / battery water item received into stock on a date. Optionally pass the counted stock afterwards so any difference is saved as a count correction. Requires owner confirmation.",
     "parameters": _schema({"date": _s("YYYY-MM-DD"), "item": _n("Item id"), "qty": _n("Units received (whole number)"),
                            "count": _n("Optional: units counted on the shelf after receiving")}, ["date", "item", "qty"])},
    {"name": "set_other_rates",
     "description": "Set the selling price and/or buying price of one engine oil / battery water item. Entries already saved keep the rate they were made at; the new rate applies from now on. Requires owner confirmation.",
     "parameters": _schema({"item": _n("Item id"), "price": _n("New selling price per unit"), "cost": _n("New buying price per unit")}, ["item"])},
    {"name": "add_other_item",
     "description": "Add a new engine oil or battery water item (a new brand or size). Requires owner confirmation.",
     "parameters": _schema({"group": _s(None, ["oil", "water"]), "name": _s("Brand and product, e.g. Mak 4T 15W40"), "size": _s("e.g. 1000 ml"),
                            "price": _n("Selling price"), "cost": _n("Buying price"), "opening": _n("Stock on hand now")}, ["group", "name", "size"])},
]

WRITE_NAMES = {d["name"] for d in WRITE_DECLS}
READ_NAMES = {d["name"] for d in READ_DECLS}


def _err(e):
    if isinstance(e, HTTPException):
        return {"error": str(e.detail)}
    return {"error": str(e)}


def run_read(name, args):
    balance, products = _mods()
    try:
        if name == "get_other_products":
            groups = [args["group"]] if args.get("group") in products.GROUPS else list(products.GROUPS)
            out = []
            for g in groups:
                r = products.report(g, _pw())
                out.append({"group": g, "label": products.GROUPS[g], "months": r["months"], "items": r["items"]})
            return out
        if name == "get_other_product_history":
            return products.recent_moves(int(args.get("item")), _pw())
        if name == "get_cash_summary":
            r = balance.cash_summary(_pw())
            r["movements"] = r["movements"][:40]
            return r
        if name == "get_cash_days":
            n = max(1, min(120, int(args.get("days") or 31)))
            return {"days": balance.cash_days(_pw())["days"][:n]}
        if name == "get_daily_report":
            return balance.daily_report(str(args.get("month") or ""), _pw())
        if name == "get_cash_entries":
            return {"entries": balance.cash_entries()["entries"][:60], "removed": balance.cash_removed(_pw())["removed"][:40]}
        if name == "get_shift_sheet":
            return balance.get_shift(str(args.get("date")), str(args.get("shift")))
        if name == "get_day_balance":
            return balance.day_summary(str(args.get("date")))
        if name == "get_creditors_and_borrowings":
            return {"creditors": balance.creditors_accounts()["creditors"], "borrowings": balance.borrowings()["lenders"]}
    except Exception as e:  # a lookup problem must never break the chat
        return _err(e)
    return {"error": f"unknown read tool {name}"}


def _item(iid):
    _, products = _mods()
    try:
        iid = int(iid)
    except (TypeError, ValueError):
        return None
    return next((i for i in products._items() if i["id"] == iid and i.get("active", True)), None)


def _label(it):
    return f"{it['name']} {it['size']}" if it else "unknown item"


def summarize(name, args):
    _, products = _mods()
    it = _item(args.get("item"))
    if name == "record_other_sale":
        return f"Record sale on {args.get('date')}: {args.get('qty')} × {_label(it)}"
    if name == "receive_other_stock":
        extra = f", then counted stock {args.get('count')}" if args.get("count") is not None else ""
        return f"Record stock received on {args.get('date')}: {args.get('qty')} × {_label(it)}{extra}"
    if name == "set_other_rates":
        parts = []
        if args.get("price") is not None and it:
            parts.append(f"selling ₹{it['price']} → ₹{args['price']}")
        if args.get("cost") is not None and it:
            parts.append(f"buying ₹{it['cost']} → ₹{args['cost']}")
        return f"Change rates for {_label(it)}: " + (", ".join(parts) or "no change")
    if name == "add_other_item":
        return f"Add new item to {products.GROUPS.get(args.get('group'), args.get('group'))}: {args.get('name')} {args.get('size')}, stock {args.get('opening', 0)}"
    return f"Run {name} with {json.dumps(args)}"


def execute(name, args):
    _, products = _mods()
    try:
        if name in ("record_other_sale", "receive_other_stock"):
            it = _item(args.get("item"))
            if not it:
                return {"confirmed": False, "error": "No such item. Call get_other_products to get the item id."}
            line = products.Line(item=it["id"], qty=int(args["qty"]), count=int(args["count"]) if args.get("count") is not None else None)
            body = products.MoveBody(date=str(args["date"]), by=BY, note="Entered by the AI Assistant", lines=[line])
            products._record("sale" if name == "record_other_sale" else "recv", body)
            stock = products._stock_map(products._items(), products._moves())[it["id"]]
            return {"confirmed": True, "item": _label(it), "date": args["date"], "stockNow": stock}
        if name == "set_other_rates":
            it = _item(args.get("item"))
            if not it:
                return {"confirmed": False, "error": "No such item."}
            old = {"price": it["price"], "cost": it["cost"]}
            price = args["price"] if args.get("price") is not None else it["price"]
            cost = args["cost"] if args.get("cost") is not None else it["cost"]
            products.set_rates(products.RatesBody(rates=[products.RateRow(item=it["id"], price=price, cost=cost)]), _pw())
            return {"confirmed": True, "item": _label(it), "old": old, "new": {"price": price, "cost": cost}}
        if name == "add_other_item":
            r = products.add_item(products.NewItem(group=args["group"], name=args["name"], size=args["size"],
                                                   price=args.get("price") or 0, cost=args.get("cost") or 0,
                                                   opening=int(args.get("opening") or 0), by=BY))
            return {"confirmed": True, "id": r["id"]}
    except Exception as e:
        return {"confirmed": False, **_err(e)}
    return {"confirmed": False, "error": f"unknown write tool {name}"}


GUIDE = (
    "Cash and other products: you can also read the cash balance sheet (get_cash_summary, get_cash_days, get_daily_report, "
    "get_cash_entries, get_shift_sheet, get_day_balance, get_creditors_and_borrowings) and the Other products section "
    "(engine oil and battery water: get_other_products, get_other_product_history). A negative cash difference is cash short, "
    "positive is excess; the reason the staff gave is included. Gas cylinders are not in the app yet. For oil or battery water "
    "changes use record_other_sale, receive_other_stock, set_other_rates or add_other_item (call get_other_products first for "
    "the item id; each shows the owner a Confirm card). You cannot enter or remove balance-sheet cash, deposits or borrowed "
    "cash: those are the managers' records, so explain what you see and tell the owner which screen to use.\n\n"
)
