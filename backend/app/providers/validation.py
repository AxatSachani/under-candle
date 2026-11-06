"""Checks shared by all market data providers."""

from decimal import Decimal


def book_problem(
    bids: tuple[tuple[Decimal, Decimal], ...], asks: tuple[tuple[Decimal, Decimal], ...]
) -> str | None:
    """Why a snapshot is unusable, or None. Bids must be strictly descending, asks strictly
    ascending, all values finite and positive, and the book must not be crossed."""
    for side, levels in (("bid", bids), ("ask", asks)):
        for price, quantity in levels:
            if not price.is_finite() or not quantity.is_finite() or price <= 0 or quantity <= 0:
                return f"non-positive or non-finite {side} level {price} x {quantity}"
    if any(lower[0] <= higher[0] for lower, higher in zip(bids, bids[1:])):
        return "bids not strictly descending"
    if any(higher[0] <= lower[0] for lower, higher in zip(asks, asks[1:])):
        return "asks not strictly ascending"
    if bids and asks and bids[0][0] >= asks[0][0]:
        return f"crossed book: best bid {bids[0][0]} >= best ask {asks[0][0]}"
    return None
