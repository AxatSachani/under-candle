from decimal import Decimal

from app.providers.validation import book_problem


def levels(*rows: tuple[str, str]) -> tuple[tuple[Decimal, Decimal], ...]:
    return tuple((Decimal(price), Decimal(quantity)) for price, quantity in rows)


def test_a_well_formed_book_has_no_problem() -> None:
    assert book_problem(levels(("100.2", "1"), ("100.1", "2")), levels(("100.3", "1"), ("100.4", "0.5"))) is None
    assert book_problem((), ()) is None


def test_unusable_books_are_named() -> None:
    assert "crossed" in book_problem(levels(("100.4", "1")), levels(("100.3", "1")))
    assert "crossed" in book_problem(levels(("100.3", "1")), levels(("100.3", "1")))
    assert "bids" in book_problem(levels(("100.1", "1"), ("100.2", "1")), ())
    assert "asks" in book_problem((), levels(("100.4", "1"), ("100.3", "1")))
    assert "non-positive" in book_problem(levels(("100.1", "0")), ())
    assert "non-positive" in book_problem((), levels(("NaN", "1")))
