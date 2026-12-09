"""Email a backup file to the owner, so a copy lives outside the database.

Uses Resend's HTTP API (Render's free tier blocks normal SMTP). Needs two
environment variables on Render: RESEND_API_KEY and BACKUP_EMAIL. With
Resend's free test sender the mail can only go to the address the Resend
account was made with, which is fine for one owner.
"""
import base64
import datetime
import json
import os

import httpx

import database as db

SENDER = os.environ.get("BACKUP_FROM", "Pump Readings <onboarding@resend.dev>")


def configured() -> bool:
    return bool(os.environ.get("RESEND_API_KEY") and os.environ.get("BACKUP_EMAIL"))


def send_backup(backup: dict) -> dict:
    """Send one backup (as returned by db.get_backup). Never raises: the result says what happened."""
    if not configured():
        return {"ok": False, "error": "Email is not set up yet (RESEND_API_KEY and BACKUP_EMAIL on Render)."}
    day = backup["createdAt"][:10]
    raw = json.dumps(backup["data"], indent=1).encode()
    body = {
        "from": SENDER,
        "to": [os.environ["BACKUP_EMAIL"]],
        "subject": f"Pump Readings backup {day}",
        "text": f"Backup of all Pump Readings data taken {backup['createdAt']}. Keep this file safe.",
        "attachments": [{"filename": f"pump-readings-backup-{day}.json", "content": base64.b64encode(raw).decode()}],
    }
    try:
        r = httpx.post(os.environ.get("RESEND_URL", "https://api.resend.com/emails"), json=body, timeout=30,
                       headers={"Authorization": "Bearer " + os.environ["RESEND_API_KEY"]})
        ok = r.status_code < 300
        res = {"ok": ok, "error": "" if ok else f"Email service said {r.status_code}: {r.text[:200]}"}
    except Exception as e:  # network trouble must never break the backup itself
        res = {"ok": False, "error": f"Could not reach the email service: {e}"}
    res["at"] = datetime.datetime.utcnow().isoformat() + "Z"
    res["backupId"] = backup["id"]
    db.set_setting("backup_email_last", res)
    return res
