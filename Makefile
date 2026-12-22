.PHONY: setup web web-api benchmark test-python test-swift test-js test ios-generate ios-open

setup:
	uv venv && uv pip install -e ".[dev]"

web:
	python3 -m http.server 8765 --bind 0.0.0.0 --directory web

web-api:
	PYTHONPATH=engine .venv/bin/uvicorn server.app:app --host 0.0.0.0 --port 8765 --reload

benchmark:
	PYTHONPATH=engine .venv/bin/python engine/benchmarks/run_benchmark.py

test-python:
	.venv/bin/pytest -v

test-swift:
	cd Packages/CytoCountCore && swift run -c release CytoCountSelfTest

test-js:
	node --input-type=module -e "import { DEMO_PRESETS, generateSyntheticSlide, analyzeRGBA } from './web/engine/cv-core.js'; const s = generateSyntheticSlide(DEMO_PRESETS[0]); const r = analyzeRGBA(s.rgba, s.width, s.height, {}, false); console.log('JS OK:', r.cells.length, 'cells in', Math.round(r.timings_ms.total), 'ms'); if (r.cells.length < 45) process.exit(1);"

test: test-python test-swift test-js

ios-generate:
	xcodegen generate

ios-open: ios-generate
	open CytoCount.xcodeproj
