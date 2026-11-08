"""Public website endpoints (no session): newsletter sign-up and the contact form.

Writes still pass the same-origin check in main, so only our own pages can post. Each client
IP gets a few submissions per hour (Redis fixed window). A hidden `website` field is a
honeypot: bots that fill it get a normal-looking reply and nothing is stored.
"""

from __future__ import annotations

import re
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from .ratelimit import hit

router = APIRouter(prefix="/api/v1/public")

SUBMISSIONS_PER_HOUR = 5
# Deliberately simple: one @, a dot in the domain, no spaces. Delivery is the real test.
EMAIL = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")


def _client_ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"


async def _limit(request: Request, kind: str) -> None:
    allowed, retry = await hit(request.app.state.redis, f"public:{kind}:{_client_ip(request)}", SUBMISSIONS_PER_HOUR, 3600)
    if not allowed:
        raise HTTPException(status_code=429, detail="too many submissions; try again later", headers={"Retry-After": str(retry)})


def _email(value: str) -> str:
    value = value.strip()
    if len(value) > 254 or not EMAIL.match(value):
        raise HTTPException(status_code=422, detail="enter a valid email address")
    return value


class Newsletter(BaseModel):
    email: str = Field(max_length=254)
    source: str = Field(default="", max_length=40)
    website: str = Field(default="", max_length=200)  # honeypot


class Contact(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    email: str = Field(max_length=254)
    company: str = Field(default="", max_length=120)
    topic: Literal["general", "sales", "support", "partnership", "press", "privacy"] = "general"
    message: str = Field(min_length=10, max_length=5000)
    website: str = Field(default="", max_length=200)  # honeypot


@router.post("/newsletter", status_code=202)
async def newsletter(request: Request, body: Newsletter) -> dict[str, str]:
    await _limit(request, "newsletter")
    email = _email(body.email)
    if not body.website:
        # The same reply whether or not the address was already subscribed.
        await request.app.state.pg.execute(
            "INSERT INTO newsletter_subscribers (email_lower, email, source) VALUES ($1, $2, $3) ON CONFLICT (email_lower) DO NOTHING",
            email.lower(), email, body.source.strip(),
        )
    return {"status": "subscribed"}


@router.post("/contact", status_code=202)
async def contact(request: Request, body: Contact) -> dict[str, str]:
    await _limit(request, "contact")
    email = _email(body.email)
    if not body.name.strip() or len(body.message.strip()) < 10:
        raise HTTPException(status_code=422, detail="add your name and a message of at least 10 characters")
    if not body.website:
        await request.app.state.pg.execute(
            "INSERT INTO contact_messages (name, email, company, topic, message) VALUES ($1, $2, $3, $4, $5)",
            body.name.strip(), email, body.company.strip(), body.topic, body.message.strip(),
        )
    return {"status": "received"}
