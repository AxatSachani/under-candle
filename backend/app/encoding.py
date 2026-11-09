"""Fast JSON for the market-data API.

FastAPI turns every returned dict into JSON with `jsonable_encoder` (a Python walk over every
value) and, when the endpoint declares a return type, validates the result against it first.
For a 100-bar footprint (about 330 kB of JSON) that is ~37 ms of event-loop time per user, paid
again for every user even when the result itself was computed once and shared. orjson encodes
the same document in under a millisecond.

`EncodedJSONRoute` keeps endpoint functions unchanged (they still return dicts, which tests and
internal callers use) and encodes their result with orjson at the HTTP layer, producing the same
JSON as FastAPI: Decimals become numbers (an integer when whole), datetimes ISO 8601 strings,
tuples and sets arrays.
"""

from __future__ import annotations

import functools
import inspect
from collections.abc import Callable
from datetime import date, datetime, time
from decimal import Decimal
from typing import Any

import orjson
from fastapi.encoders import jsonable_encoder
from fastapi.routing import APIRoute
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool
from starlette.responses import Response

OPTIONS = orjson.OPT_NON_STR_KEYS | orjson.OPT_SERIALIZE_NUMPY


def _default(value: Any) -> Any:
    if isinstance(value, Decimal):
        # FastAPI's decimal_encoder: whole numbers as integers, others as floats.
        return int(value) if value.as_tuple().exponent >= 0 else float(value)
    if isinstance(value, (set, frozenset)):
        return list(value)
    if isinstance(value, BaseModel):
        return value.model_dump(mode="json")
    if isinstance(value, (datetime, date, time)):
        return value.isoformat()
    return jsonable_encoder(value)


def fast_json(content: Any) -> bytes:
    return orjson.dumps(content, default=_default, option=OPTIONS)


class JSONBytes(Response):
    media_type = "application/json"


def _encoded(endpoint: Callable[..., Any], status_code: int | None) -> Callable[..., Any]:
    """The endpoint, with dict and list results returned as orjson-encoded responses. Anything
    else (a Response, None for 204) goes back to FastAPI unchanged."""
    is_async = inspect.iscoroutinefunction(endpoint)

    @functools.wraps(endpoint)
    async def wrapper(*args: Any, **kwargs: Any) -> Any:
        result = await endpoint(*args, **kwargs) if is_async else await run_in_threadpool(endpoint, *args, **kwargs)
        if isinstance(result, (dict, list)):
            return JSONBytes(fast_json(result), status_code=status_code or 200)
        return result

    return wrapper


class EncodedJSONRoute(APIRoute):
    """An APIRoute whose dict/list results skip FastAPI's encoder and response validation."""

    def __init__(self, path: str, endpoint: Callable[..., Any], **kwargs: Any) -> None:
        super().__init__(path, _encoded(endpoint, kwargs.get("status_code")), **kwargs)
