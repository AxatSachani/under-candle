import pytest

from app import live


@pytest.fixture(autouse=True)
def fresh_shared_results():
    """Live endpoint results are shared for a second; a test must never see another test's."""
    live._shared.clear()
    yield
    live._shared.clear()
