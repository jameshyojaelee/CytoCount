.PHONY: setup web web-api benchmark test-python test-swift test-js test-contract test ios-generate ios-open

# API server address. The API has no login, so expose it only on a trusted network: make web-api HOST=0.0.0.0
HOST ?= 127.0.0.1
PORT ?= 8765

setup:
	uv venv && uv pip install -e ".[dev]"

web:
	python3 -m http.server $(PORT) --bind $(HOST) --directory web

web-api:
	PYTHONPATH=engine .venv/bin/uvicorn server.app:app --host $(HOST) --port $(PORT) --reload

benchmark:
	PYTHONPATH=engine .venv/bin/python engine/benchmarks/run_benchmark.py

test-python:
	.venv/bin/pytest -v

test-swift:
	cd Packages/CytoCountCore && swift run -c release CytoCountSelfTest
	cd Packages/CytoCountCore && swift test -c release

test-js:
	@for f in web/*.js web/engine/*.js web/engine/*.mjs web/ui/*.js; do node --check "$$f" || exit 1; done; echo "JS syntax OK"
	node --input-type=module -e "import { DEMO_PRESETS, generateSyntheticSlide, analyzeRGBA } from './web/engine/cv-core.js'; const s = generateSyntheticSlide(DEMO_PRESETS[0]); const r = analyzeRGBA(s.rgba, s.width, s.height, {}, false); console.log('JS OK:', r.cells.length, 'cells in', Math.round(r.timings_ms.total), 'ms'); if (r.cells.length < 48 || r.cells.length > 62) process.exit(1);"
	node web/engine/test_focus_stack.mjs
	node web/engine/test_fl_compensation.mjs
	node web/engine/test_lab_math.mjs
	node web/engine/test_bench_assist.mjs
	node web/engine/test_export.mjs
	node web/engine/test_contract.mjs
	node web/engine/test_fluorescence_v28.mjs
	node web/engine/test_v29_features.mjs

# Contract files (schema, exact math) and the mutation tests of the accuracy gates. Also part of test-python.
test-contract:
	.venv/bin/pytest -v engine/tests/test_benchmark_gates.py

test: test-python test-swift test-js

ios-generate:
	xcodegen generate

ios-open: ios-generate
	open CytoCount.xcodeproj
