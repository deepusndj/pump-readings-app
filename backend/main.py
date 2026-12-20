"""
Pump Readings standalone backend.

A single FastAPI app that serves:
  - the JSON API under /api/*
  - the static frontend (everything in ../frontend) at /

Run locally:
    pip install -r requirements.txt
    uvicorn main:app --reload --port 8000

Deploy (Render, free tier): see ../README.md
"""
import asyncio
import logging
import os
import datetime
from typing import Optional, List
from zoneinfo import ZoneInfo

from fastapi import FastAPI, HTTPException, Header, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import JSONResponse
from pydantic import BaseModel

import database as db
import ai_assistant
import notify
import balance
import products

OWNER_PASSWORD = os.environ.get("OWNER_PASSWORD", "changeme")

logger = logging.getLogger("daily_briefing")

# Daily Gemini briefing -> Telegram push, run inside this process on its own
# timer (no external trigger needed). Defaults to 4:30pm NZ time; override
# with env vars if the station's needs change without a code edit.
DAILY_BRIEFING_ENABLED = os.environ.get("DAILY_BRIEFING_ENABLED", "true").strip().lower() not in ("false", "0", "")
DAILY_BRIEFING_TIME = os.environ.get("DAILY_BRIEFING_TIME", "16:30").strip()
DAILY_BRIEFING_TZ = os.environ.get("DAILY_BRIEFING_TZ", "Pacific/Auckland").strip()
# Weekly self-check ("Friday" diagnostics): runs on this weekday (0=Mon) at this
# local time and always reports to Telegram, all-clear or not.
WEEKLY_CHECK_ENABLED = os.environ.get("WEEKLY_CHECK_ENABLED", "true").strip().lower() not in ("false", "0", "")
WEEKLY_CHECK_WEEKDAY = int(os.environ.get("WEEKLY_CHECK_WEEKDAY", "0"))
WEEKLY_CHECK_TIME = os.environ.get("WEEKLY_CHECK_TIME", "09:00").strip()

app = FastAPI(title="Pump Readings API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)
app.include_router(balance.router)
app.include_router(products.router)


async def get_or_generate_daily_briefing(force: bool = False) -> dict:
    """Shared by the owner-facing /api/ai/briefing endpoint and the daily
    scheduled push below, so both honor the same once-a-day Gemini cache
    (Gemini's free tier has a small daily quota)."""
    today = datetime.date.today().isoformat()
    cached = db.get_setting("dailyBriefing", {})
    if not force and cached.get("dateKey") == today and cached.get("text"):
        return {"text": cached["text"], "generatedAt": cached["generatedAt"], "cached": True}

    text = await ai_assistant.generate_briefing()
    generated_at = now_iso()
    db.set_setting("dailyBriefing", {"text": text, "generatedAt": generated_at, "dateKey": today})
    return {"text": text, "generatedAt": generated_at, "cached": False}


def _seconds_until_next_run(hour: int, minute: int, tz: ZoneInfo) -> float:
    now = datetime.datetime.now(tz)
    target = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if target <= now:
        target += datetime.timedelta(days=1)
    return (target - now).total_seconds()


def plain_evening_summary() -> str:
    """Numbers-only summary built straight from the database — no AI. Used
    when Gemini is unavailable so the 4:30pm Telegram message still arrives."""
    tz = ZoneInfo(DAILY_BRIEFING_TZ)
    today = datetime.datetime.now(tz).date()
    first = today.replace(day=1)
    t = _day_figures(today.isoformat())
    lines = []
    if t["entered"]:
        lines.append(
            f"Today ({today.isoformat()}): petrol {t['petrolL']} L, diesel {t['dieselL']} L, "
            f"revenue {t['revenue']:.0f}, cost {t['operatingCost']:.0f}, net {t['netProfit']:.0f}."
            + (" Needs review (meter-reset flag)." if t.get("status") == "needs_review" else ""))
    else:
        lines.append(f"Today ({today.isoformat()}): no reading entered yet.")
    petrol = diesel = revenue = cost = net = 0.0
    entered_days = 0
    missing = []
    d = first
    while d < today:
        f = _day_figures(d.isoformat())
        if f["entered"]:
            entered_days += 1
            petrol += f["petrolL"]; diesel += f["dieselL"]; revenue += f["revenue"]
            cost += f["operatingCost"]; net += f["netProfit"]
        else:
            missing.append(d.isoformat())
        d += datetime.timedelta(days=1)
    if t["entered"]:
        entered_days += 1
        petrol += t["petrolL"]; diesel += t["dieselL"]; revenue += t["revenue"]
        cost += t["operatingCost"]; net += t["netProfit"]
    lines.append(
        f"Month to date ({entered_days} days): petrol {petrol:.0f} L, diesel {diesel:.0f} L, "
        f"revenue {revenue:.0f}, cost {cost:.0f}, net {net:.0f}.")
    lines.append("Missing readings: " + (", ".join(missing) if missing else "none") + ".")
    return "\n".join(lines)


async def send_daily_briefing_now(force: bool = False) -> dict:
    """Generate (or reuse today's cached) AI briefing and push it to every
    configured notify channel (Telegram, ntfy). If Gemini is unavailable or
    errors, fall back to a plain numbers summary so a message always goes
    out. Used by the scheduled loop below and the owner-triggered manual-send
    endpoint, so a one-off test push behaves like the real 4:30pm run."""
    try:
        if not ai_assistant.ai_configured():
            raise RuntimeError("No AI key (GEMINI_API_KEY or NVIDIA_API_KEY) set on the server")
        result = await get_or_generate_daily_briefing(force=force)
        notify.push("Daily Briefing", result["text"])
        return {"sent": True, "cached": result["cached"], "text": result["text"], "generatedAt": result["generatedAt"]}
    except Exception as e:
        logger.error("daily briefing: AI failed, sending plain summary instead: %r", e)
        text = await asyncio.to_thread(plain_evening_summary)
        notify.push("Evening summary", text)
        return {"sent": True, "fallback": True, "reason": str(e), "text": text}


async def _daily_briefing_loop():
    try:
        hour_str, minute_str = DAILY_BRIEFING_TIME.split(":")
        hour, minute = int(hour_str), int(minute_str)
        tz = ZoneInfo(DAILY_BRIEFING_TZ)
    except Exception:
        logger.error("daily briefing scheduler disabled: bad DAILY_BRIEFING_TIME=%r or DAILY_BRIEFING_TZ=%r",
                      DAILY_BRIEFING_TIME, DAILY_BRIEFING_TZ)
        return

    while True:
        wait_s = _seconds_until_next_run(hour, minute, tz)
        logger.info("daily briefing: next run in %.0f min (%s %s)", wait_s / 60, DAILY_BRIEFING_TIME, DAILY_BRIEFING_TZ)
        await asyncio.sleep(wait_s)
        try:
            result = await send_daily_briefing_now(force=False)
            logger.info("daily briefing: %s", result)
        except Exception as e:
            logger.error("daily briefing: failed: %r", e)
        # Sleep past the target minute so the next loop iteration's
        # "already passed today" check rolls over to tomorrow.
        await asyncio.sleep(60)


async def run_weekly_diagnostics() -> dict:
    """Checks the things that have actually broken before: database
    reachability/speed, missing readings, backups, Gemini, and Telegram
    delivery. Returns {ok, issues, lines}."""
    import time
    issues, lines = [], []

    # database + data freshness
    try:
        t0 = time.monotonic()
        h = await asyncio.to_thread(db.health_summary)
        ms = int((time.monotonic() - t0) * 1000)
        lines.append(f"Database: OK ({ms} ms)")
        if ms > 5000:
            issues.append(f"Database is slow ({ms} ms)")
        last = h.get("lastReadingDate")
        since = h.get("daysSinceLastReading")
        if last is None:
            issues.append("No readings in the database at all")
        else:
            lines.append(f"Last reading: {last} ({since} days ago)")
            if since is not None and since >= 3:
                issues.append(f"No reading entered for {since} days (last: {last})")
        missing = h.get("missingDaysLast14") or []
        lines.append(f"Missing readings, last 14 days: {', '.join(missing) if missing else 'none'}")
        if len(missing) > 3:
            issues.append(f"{len(missing)} days missing in the last 14")
        age = h.get("backupAgeDays")
        if age is None:
            issues.append("No backup has ever been made")
        else:
            lines.append(f"Last backup: {age} days ago")
            if age >= 35:
                issues.append(f"Last backup is {age} days old — make one in Summary > Backups")
    except Exception as e:
        issues.append(f"Database check failed: {e!r}")
        lines.append("Database: FAILED")

    # Gemini
    if not ai_assistant.ai_configured():
        issues.append("AI is not configured (no GEMINI_API_KEY or NVIDIA_API_KEY)")
        lines.append("Gemini: not configured")
    else:
        try:
            t0 = time.monotonic()
            await ai_assistant.gemini_generate({"contents": [{"role": "user", "parts": [{"text": "Reply with the single word OK."}]}]})
            lines.append(f"Gemini: OK ({int((time.monotonic() - t0) * 1000)} ms)")
        except Exception as e:
            issues.append(f"Gemini not responding: {e}")
            lines.append("Gemini: FAILED")

    # Telegram: the delivery of this report is itself the proof; flag if unconfigured
    if not (notify.TELEGRAM_URL and notify.TELEGRAM_CHAT_ID):
        issues.append("Telegram is not configured on the server")

    return {"ok": not issues, "issues": issues, "lines": lines}


def _weekly_report_text(result: dict) -> tuple:
    if result["ok"]:
        title = "Weekly check: all OK"
        body = "Everything is working.\n" + "\n".join(result["lines"])
    else:
        n = len(result["issues"])
        title = f"Weekly check: {n} issue{'s' if n != 1 else ''}"
        body = "Needs attention:\n- " + "\n- ".join(result["issues"]) + "\n\nDetails:\n" + "\n".join(result["lines"])
    return title, body


async def _weekly_check_loop():
    try:
        hour_str, minute_str = WEEKLY_CHECK_TIME.split(":")
        hour, minute = int(hour_str), int(minute_str)
        tz = ZoneInfo(DAILY_BRIEFING_TZ)
    except Exception:
        logger.error("weekly check disabled: bad WEEKLY_CHECK_TIME=%r", WEEKLY_CHECK_TIME)
        return
    while True:
        now = datetime.datetime.now(tz)
        target = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
        target += datetime.timedelta(days=(WEEKLY_CHECK_WEEKDAY - now.weekday()) % 7)
        if target <= now:
            target += datetime.timedelta(days=7)
        wait_s = (target - now).total_seconds()
        logger.info("weekly check: next run in %.1f h", wait_s / 3600)
        await asyncio.sleep(wait_s)
        try:
            result = await run_weekly_diagnostics()
            title, body = _weekly_report_text(result)
            notify.push(title, body)
            logger.info("weekly check: %s", title)
        except Exception as e:
            logger.error("weekly check: failed: %r", e)
            notify.push("Weekly check: could not run", repr(e))
        await asyncio.sleep(60)


@app.on_event("startup")
async def _startup():
    db.init_db()
    if DAILY_BRIEFING_ENABLED:
        asyncio.create_task(_daily_briefing_loop())
    if WEEKLY_CHECK_ENABLED:
        asyncio.create_task(_weekly_check_loop())


def now_iso():
    return datetime.datetime.utcnow().isoformat() + "Z"


def require_owner(x_owner_password: Optional[str] = Header(None)):
    if not x_owner_password or x_owner_password != OWNER_PASSWORD:
        raise HTTPException(status_code=401, detail="Invalid owner password")


# ---------------------------------------------------------------------------
# Readings
# ---------------------------------------------------------------------------

class PumpReading(BaseModel):
    initial: float
    final: float
    test: float = 0
    litres: float = 0
    confirmedReset: bool = False
    overridden: bool = False


class ReadingDoc(BaseModel):
    pumps: dict
    totals: dict
    enteredBy: str = ""
    status: str = "ok"


@app.get("/api/readings")
def list_readings(date_from: Optional[str] = Query(None, alias="from"),
                   date_to: Optional[str] = Query(None, alias="to"),
                   limit: int = 1000):
    return db.list_readings(date_from, date_to, limit)


@app.get("/api/readings/{date}")
def get_reading(date: str):
    doc = db.get_reading(date)
    if doc is None:
        raise HTTPException(status_code=404, detail="Not found")
    return doc


@app.put("/api/readings/{date}")
def put_reading(date: str, doc: ReadingDoc):
    was_new = db.get_reading(date) is None
    data = doc.dict()
    data["submittedAt"] = now_iso()
    db.upsert_reading(date, data)
    totals = data.get("totals") or {}
    who = data.get("enteredBy") or "someone"
    notify.push(
        "Reading submitted" if was_new else "Reading updated",
        f"{date} by {who} — petrol {round(totals.get('petrol', 0) or 0, 2)} L, diesel {round(totals.get('diesel', 0) or 0, 2)} L",
    )
    return db.get_reading(date)


@app.delete("/api/readings/{date}")
def delete_reading(date: str, x_owner_password: Optional[str] = Header(None)):
    require_owner(x_owner_password)
    db.delete_reading(date)
    notify.push("Reading deleted", f"{date} — deleted by owner", priority="high")
    return {"ok": True}


# ---------------------------------------------------------------------------
# Costs
# ---------------------------------------------------------------------------

class CostItem(BaseModel):
    category: str
    amount: float
    note: str = ""


class CostAppend(BaseModel):
    category: str
    amount: float
    note: str = ""
    enteredBy: str = ""


class CostReplace(BaseModel):
    items: List[CostItem]
    enteredBy: str = ""


class CostCategoryAmount(BaseModel):
    category: str
    amount: float
    enteredBy: str = ""


@app.get("/api/costs")
def list_costs(date_from: Optional[str] = Query(None, alias="from"),
               date_to: Optional[str] = Query(None, alias="to"),
               limit: int = 1000):
    return db.list_costs(date_from, date_to, limit)


@app.get("/api/costs/{date}")
def get_cost(date: str):
    doc = db.get_cost(date)
    if doc is None:
        return {"date": date, "items": [], "enteredBy": "", "submittedAt": None}
    return doc


@app.post("/api/costs/{date}/items")
def add_cost_item(date: str, item: CostAppend):
    """Employee's one-at-a-time expense entry: append a new item."""
    existing = db.get_cost(date)
    items = existing["items"] if existing else []
    items.append({"category": item.category, "amount": item.amount, "note": item.note})
    db.upsert_cost(date, items, item.enteredBy, now_iso())
    notify.push("Expense added", f"{date} by {item.enteredBy or 'someone'} — {item.category}: {item.amount}")
    return db.get_cost(date)


@app.put("/api/costs/{date}")
def replace_cost(date: str, body: CostReplace, x_owner_password: Optional[str] = Header(None)):
    """Owner's month-grid editor: replace the whole items list for a date."""
    require_owner(x_owner_password)
    db.upsert_cost(date, [i.dict() for i in body.items], body.enteredBy, now_iso())
    notify.push("Cost entry updated", f"{date} — edited by owner")
    return db.get_cost(date)


@app.put("/api/costs/{date}/category")
def set_cost_category(date: str, body: CostCategoryAmount, x_owner_password: Optional[str] = Header(None)):
    """Owner cost-table single-cell edit, and the stock tab's Fuel Purchase auto-calc."""
    require_owner(x_owner_password)
    db.upsert_cost_category_amount(date, body.category, body.amount, body.enteredBy)
    notify.push("Cost updated", f"{date} — {body.category}: {body.amount}")
    return db.get_cost(date)


@app.delete("/api/costs/{date}/category/{category}")
def delete_cost_category(date: str, category: str, x_owner_password: Optional[str] = Header(None)):
    require_owner(x_owner_password)
    db.delete_cost_category(date, category)
    notify.push("Cost category removed", f"{date} — {category} deleted by owner", priority="high")
    return {"ok": True}


@app.delete("/api/costs/{date}")
def delete_cost(date: str, x_owner_password: Optional[str] = Header(None)):
    require_owner(x_owner_password)
    db.delete_cost(date)
    notify.push("Cost entry deleted", f"{date} — deleted by owner", priority="high")
    return {"ok": True}


# ---------------------------------------------------------------------------
# Stock
# ---------------------------------------------------------------------------

class TankEntry(BaseModel):
    dip: float = 0
    received: float = 0
    note: str = ""


class StockDoc(BaseModel):
    petrol: TankEntry
    diesel: TankEntry
    cost: float = 0
    note: str = ""
    enteredBy: str = ""


FUEL_PURCHASE_CATEGORY = "Fuel Purchase"


@app.get("/api/stock")
def list_stock(date_from: Optional[str] = Query(None, alias="from"),
               date_to: Optional[str] = Query(None, alias="to"),
               limit: int = 1000):
    return db.list_stock(date_from, date_to, limit)


@app.get("/api/stock/{date}")
def get_stock(date: str):
    doc = db.get_stock(date)
    if doc is None:
        raise HTTPException(status_code=404, detail="Not found")
    return doc


@app.put("/api/stock/{date}")
def put_stock(date: str, doc: StockDoc):
    """Employee stock entry. Mirrors the original app: whenever stock cost
    changes, the Fuel Purchase cost-category line for the same date is
    recalculated to match (so the cost tab stays in sync automatically)."""
    db.upsert_stock(
        date,
        doc.petrol.dict(),
        doc.diesel.dict(),
        doc.cost,
        doc.note,
        doc.enteredBy,
        now_iso(),
    )
    if doc.cost and doc.cost > 0:
        db.upsert_cost_category_amount(date, FUEL_PURCHASE_CATEGORY, doc.cost, doc.enteredBy)
    notify.push("Stock entry saved", f"{date} by {doc.enteredBy or 'someone'}")
    return db.get_stock(date)


@app.delete("/api/stock/{date}")
def delete_stock(date: str, x_owner_password: Optional[str] = Header(None)):
    require_owner(x_owner_password)
    db.delete_stock(date)
    db.delete_cost_category(date, FUEL_PURCHASE_CATEGORY)
    notify.push("Stock entry deleted", f"{date} — deleted by owner", priority="high")
    return {"ok": True}


# ---------------------------------------------------------------------------
# Settings (rates / targets)
# ---------------------------------------------------------------------------

@app.get("/api/settings/rates")
def get_rates():
    return db.get_setting("rates", db.DEFAULT_RATES)


@app.put("/api/settings/rates")
def put_rates(body: dict, x_owner_password: Optional[str] = Header(None)):
    require_owner(x_owner_password)
    current = db.get_setting("rates", db.DEFAULT_RATES)
    current.update(body)
    db.set_setting("rates", current)
    notify.push("Rates updated", "Fuel rates changed by owner")
    return current


@app.get("/api/settings/targets")
def get_targets():
    return db.get_setting("targets", db.DEFAULT_TARGETS)


@app.put("/api/settings/targets")
def put_targets(body: dict, x_owner_password: Optional[str] = Header(None)):
    require_owner(x_owner_password)
    current = db.get_setting("targets", db.DEFAULT_TARGETS)
    current.update(body)
    db.set_setting("targets", current)
    notify.push("Targets updated", "Monthly targets changed by owner")
    return current


# ---------------------------------------------------------------------------
# AI Assistant (owner-only) — ported from the original artifact's AI tab,
# backed by Google Gemini's free API tier instead of window.claude.complete.
# ---------------------------------------------------------------------------

class AiSendBody(BaseModel):
    history: list = []
    message: str


class AiResolveBody(BaseModel):
    history: list = []
    decisions: List[bool] = []


class AiBriefingBody(BaseModel):
    force: bool = False


def _ai_result(result: dict) -> dict:
    # `history` here is what the frontend should store and resend next time
    # (Gemini's own "contents" array) — renamed so it doesn't read as a
    # browser history object.
    out = {"status": result["status"], "history": result["contents"]}
    if result["status"] == "done":
        out["text"] = result["text"]
    else:
        out["pending"] = result["pending"]
    return out


@app.get("/api/ai/status")
def ai_status():
    return {"configured": ai_assistant.ai_configured(), "suggestions": ai_assistant.AI_SUGGESTIONS}


@app.post("/api/ai/briefing")
async def ai_briefing(body: AiBriefingBody, x_owner_password: Optional[str] = Header(None)):
    """Gemini's free tier has a small daily request quota, and the Summary
    tab's briefing used to regenerate on every page load — which burns
    through that quota fast with normal use. It's genuinely a *daily*
    briefing, so cache it per calendar day and only call Gemini again when
    the day has changed or the owner explicitly hits Refresh (force=True)."""
    require_owner(x_owner_password)
    if not ai_assistant.ai_configured():
        raise HTTPException(status_code=503, detail="AI Assistant isn't set up yet (no GEMINI_API_KEY or NVIDIA_API_KEY on the server).")

    try:
        return await get_or_generate_daily_briefing(force=body.force)
    except ai_assistant.AiNotConfigured as e:
        raise HTTPException(status_code=503, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"AI Assistant error: {e}")


@app.post("/api/ai/briefing/send-now")
async def ai_briefing_send_now(body: AiBriefingBody, x_owner_password: Optional[str] = Header(None)):
    """Manually fire the same daily-briefing-to-Telegram push the 4:30pm
    scheduled job sends, for testing. Owner-only since it's a real push to
    the configured channels, not just a read."""
    require_owner(x_owner_password)
    try:
        result = await send_daily_briefing_now(force=body.force)
    except ai_assistant.AiNotConfigured as e:
        raise HTTPException(status_code=503, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"AI Assistant error: {e}")
    if not result["sent"]:
        raise HTTPException(status_code=503, detail=result["reason"])
    return result


@app.post("/api/ai/send")
async def ai_send(body: AiSendBody, x_owner_password: Optional[str] = Header(None)):
    require_owner(x_owner_password)
    if not ai_assistant.ai_configured():
        raise HTTPException(status_code=503, detail="AI Assistant isn't set up yet (no GEMINI_API_KEY or NVIDIA_API_KEY on the server).")
    try:
        result = await ai_assistant.send_message(body.history, body.message)
    except ai_assistant.AiNotConfigured as e:
        raise HTTPException(status_code=503, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"AI Assistant error: {e}")
    return _ai_result(result)


@app.post("/api/ai/resolve")
async def ai_resolve(body: AiResolveBody, x_owner_password: Optional[str] = Header(None)):
    require_owner(x_owner_password)
    try:
        result = await ai_assistant.resolve_turn(body.history, body.decisions)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"AI Assistant error: {e}")
    return _ai_result(result)


# ---------------------------------------------------------------------------
# Backups (owner-only) — manual "Backup now" button plus a lazy monthly
# auto-backup that fires the next time the owner opens the app after 30+
# days, since Render's free tier can't be trusted to run a background timer
# while asleep. Backups are stored as rows in Postgres itself, so they
# survive restarts/redeploys with no extra infrastructure.
# ---------------------------------------------------------------------------

@app.get("/api/backups")
def backups_list(x_owner_password: Optional[str] = Header(None)):
    require_owner(x_owner_password)
    return {"backups": db.list_backups(), "lastBackupAt": db.last_backup_at()}


@app.post("/api/backups")
def backups_create(x_owner_password: Optional[str] = Header(None)):
    """Manual 'Backup now' button."""
    require_owner(x_owner_password)
    return db.create_backup(kind="manual")


@app.post("/api/backups/check")
def backups_check(x_owner_password: Optional[str] = Header(None)):
    """Called once when the owner opens the app. Silently creates an 'auto'
    backup if the last one is 30+ days old (or none exists yet)."""
    require_owner(x_owner_password)
    created = db.maybe_auto_backup(min_days=30)
    return {"created": created, "lastBackupAt": db.last_backup_at()}


@app.get("/api/backups/{backup_id}/download")
def backups_download(backup_id: int, x_owner_password: Optional[str] = Header(None)):
    require_owner(x_owner_password)
    backup = db.get_backup(backup_id)
    if backup is None:
        raise HTTPException(status_code=404, detail="Backup not found")
    filename = f"pump-readings-backup-{backup['createdAt'][:10]}.json"
    return JSONResponse(
        content=backup["data"],
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.delete("/api/backups/{backup_id}")
def backups_delete(backup_id: int, x_owner_password: Optional[str] = Header(None)):
    require_owner(x_owner_password)
    db.delete_backup(backup_id)
    return {"ok": True}


# ---------------------------------------------------------------------------
# Health (public, no financial data) — used by the scheduled "Friday"
# watchdog/digest tasks, which can only reach this via a plain GET.
# ---------------------------------------------------------------------------

@app.get("/api/health")
def health():
    h = db.health_summary()
    try:  # Other products running low (names and counts only, no prices)
        low = [i for i in products.list_items()["items"] if i["isLow"]]
        h["otherProductsLow"] = [{"item": f"{i['name']} {i['size']}", "stock": i["stock"]} for i in low]
    except Exception:
        h["otherProductsLow"] = None
    return h


@app.get("/api/notify/test")
def notify_test():
    """Fires one real test push and reports exactly what happened —
    open this URL in a browser to troubleshoot why notifications aren't
    arriving, instead of guessing."""
    return notify.test()


def _day_figures(target: str) -> dict:
    """Server-computed figures for one date (shared by /api/digest and the
    evening Telegram summary)."""
    reading = db.get_reading(target)
    cost = db.get_cost(target)
    rates = ai_assistant.get_rates()
    rate = ai_assistant.rate_for_date(target, rates)

    sold = {}
    try:  # engine oil / battery water units sold that day
        names = {i["id"]: f"{i['name']} {i['size']}" for i in products._items()}
        for m in products._moves():
            if m.get("date") == target and m.get("kind") == "sale":
                sold[names.get(m["item"], "item")] = sold.get(names.get(m["item"], "item"), 0) + m["qty"]
    except Exception:
        pass
    if not reading:
        return {"date": target, "entered": False, "otherProductsSold": sold}

    totals = reading.get("totals") or {}
    petrol_l = totals.get("petrol") or 0
    diesel_l = totals.get("diesel") or 0
    revenue = petrol_l * rate["petrol"] + diesel_l * rate["diesel"]
    operating_cost = 0.0
    for it in ((cost or {}).get("items") or []):
        if it.get("category") != "Fuel Purchase":
            operating_cost += it.get("amount") or 0

    return {
        "otherProductsSold": sold,
        "date": target,
        "entered": True,
        "petrolL": round(petrol_l, 2),
        "dieselL": round(diesel_l, 2),
        "revenue": round(revenue, 2),
        "operatingCost": round(operating_cost, 2),
        "netProfit": round(revenue - operating_cost, 2),
        "status": reading.get("status", "ok"),
    }


@app.get("/api/digest")
def digest(date: Optional[str] = Query(None)):
    """Factual, server-computed figures for a single day (default:
    yesterday). Public and read-only, like the other GET endpoints — used
    by the scheduled 'Friday' digest task so it reports real numbers
    rather than an AI guess at arithmetic from raw JSON."""
    target = date or (datetime.date.today() - datetime.timedelta(days=1)).isoformat()
    return _day_figures(target)


@app.get("/api/month-summary")
def month_summary(month: Optional[str] = Query(None)):
    """Read-only month figures for Friday's Today screen: totals to date and one
    row per day (litres, sales, running costs, net profit). `month` is YYYY-MM;
    default is the current month. Public and read-only like the other GETs."""
    today = datetime.date.today()
    key = month or today.strftime("%Y-%m")
    try:
        y, m = (int(x) for x in key.split("-"))
        datetime.date(y, m, 1)
    except Exception:
        raise HTTPException(status_code=400, detail="month must be YYYY-MM")
    rates = ai_assistant.get_rates()
    from_d, to_d = ai_assistant.month_range(key)
    readings = sorted(db.list_readings(from_d, to_d, 100), key=lambda r: r["date"])
    costs = {}
    for c in db.list_costs(from_d, to_d, 100):
        costs[c["date"]] = costs.get(c["date"], 0) + sum(
            (it.get("amount") or 0) for it in (c.get("items") or []) if it.get("category") != "Fuel Purchase")
    mp, md = rates.get("marginPetrol", 3.6), rates.get("marginDiesel", 2.5)
    days = []
    for r in readings:
        t = r.get("totals") or {}
        p, d = t.get("petrol") or 0, t.get("diesel") or 0
        rate = ai_assistant.rate_for_date(r["date"], rates)
        rev = p * rate["petrol"] + d * rate["diesel"]
        oc = costs.get(r["date"], 0)
        days.append({"date": r["date"], "petrolL": round(p, 2), "dieselL": round(d, 2),
                     "revenue": round(rev, 2), "operatingCost": round(oc, 2),
                     "netProfit": round(p * mp + d * md - oc, 2), "status": r.get("status", "ok")})
    tot = {k: round(sum(x[k] for x in days), 2) for k in ("petrolL", "dieselL", "revenue", "operatingCost", "netProfit")}
    months = sorted({r["date"][:7] for r in db.list_readings(None, None, 1000)} | {today.strftime("%Y-%m")}, reverse=True)
    return {"month": key, "days": days, "daysEntered": len(days), "totals": tot, "months": months}


# ---------------------------------------------------------------------------
# Owner login check
# ---------------------------------------------------------------------------

@app.post("/api/owner/login")
def owner_login(x_owner_password: Optional[str] = Header(None)):
    if not x_owner_password or x_owner_password != OWNER_PASSWORD:
        raise HTTPException(status_code=401, detail="Invalid password")
    return {"ok": True}


# ---------------------------------------------------------------------------
# Static frontend
# ---------------------------------------------------------------------------

@app.middleware("http")
async def no_stale_frontend(request, call_next):
    """Phones must always check for the newest page and scripts; a cached old app.js once kept a fixed bug alive on staff phones."""
    resp = await call_next(request)
    if not request.url.path.startswith("/api"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


# Frontend build: 2026-12-15a (UPI/online returns to lenders).
# frontend files change, so Render (rootDir: backend) still redeploys.
FRONTEND_DIR = os.path.join(os.path.dirname(__file__), "..", "frontend")
if os.path.isdir(FRONTEND_DIR):
    app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")
