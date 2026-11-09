import pytest

from app.sharing import RESULTS


@pytest.fixture(autouse=True)
def fresh_shared_results():
    """Live endpoint results are shared for a second; a test must never see another test's."""
    RESULTS.clear()
    yield
    RESULTS.clear()
