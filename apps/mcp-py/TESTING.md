# Testing Guide (MCP server)

## Quick Reference

### Running Tests

```bash
# All tests
python -m pytest tests/ -v

# Unit tests only
python -m pytest tests/unit/ -v

# Single file
python -m pytest tests/unit/handlers/test_productivity.py -v

# Coverage
python -m pytest --cov=allye_mcp --cov-report=term
```

### Test File Placement

```
tests/unit/{module}/test_{file}.py
```

Mirror the `allye_mcp/` source structure:
- Source: `allye_mcp/interface/handlers/productivity_handler.py`
- Test: `tests/unit/handlers/test_productivity.py`

### Key Pattern — FakeApi

```python
from tests.conftest import FakeApi

@pytest.fixture
def fake_api():
    return FakeApi()

def test_my_handler(fake_api):
    fake_api.setup_response("endpoint", {"data": "value"})
    result = my_handler(fake_api)
    assert result == expected
```

### Shared Fixtures

See `tests/conftest.py` for:
- `FakeApi` — Mock API client
- Common fixtures for tenant, user, team context

### Coverage

- **Minimum threshold:** 50% (enforced via `pyproject.toml` `fail_under`)
- **Before a push:** `bash scripts/check-push.sh` in the root of the repository (for this part: black, flake8, mypy, pytest). It also turns on a hook that refuses content that did not pass. GitHub Actions runs no tests, it only deploys.
