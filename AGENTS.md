# CytoCount (`smart-cell-counter`) Agent & Developer Fast-Tooling Guide

## Fast Code Search
- **NEVER run `grep -rn` across the repo root** (it crawls `.venv/`, Swift `.build/`, and generated outputs).
- **ALWAYS use `git grep`**:
  ```bash
  git grep -n "pattern" -- engine/ web/ Packages/ Sources/
  ```

## Fast Tests & Benchmarks
- `pytest` is configured with `pytest-xdist` (`-n auto --dist loadgroup`) in `pyproject.toml` so `test_benchmark_gates.py`'s module fixture runs once while `test_engine.py` and other tests parallelize across CPU cores. Run:
  ```bash
  env -u CYTOCOUNT_COUNTESS_DIR PYTHONPATH=engine .venv/bin/pytest -q
  ```
  (Pass `-n 0` to run serially when debugging a single test.)
- `engine/benchmarks/run_benchmark.py` runs all 8 synthetic scenarios in parallel across CPU cores by default (pass `--workers 1` for serial execution).
- For quick single-engine iteration, run `make test-js` (~1s) or `make test-contract` before the full suite.
