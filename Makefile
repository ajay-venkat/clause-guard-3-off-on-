.PHONY: eval eval-download eval-retrieval eval-gate eval-ablations test test-ui setup-offline

eval-download:
	PYTHONPATH=backend python3 -m eval.download_cuad --out data/cuad

eval:
	PYTHONPATH=backend python3 -m eval.run_all --cuad data/cuad/CUAD_v1.json --out eval/results --seed 42

eval-offline:
	PYTHONPATH=backend python3 -m eval.run_all --cuad data/cuad/CUAD_v1.json --out eval/results --seed 42 --run-offline-ablations

eval-external:
	PYTHONPATH=backend python3 -m eval.run_all --cuad data/cuad/CUAD_v1.json --out eval/results --seed 42 --run-external-ablations

test:
	PYTHONPATH=backend pytest -v --cov=app --cov-report=term-missing backend/tests

test-ui:
	npx --yes tsx --test src/core/*.test.ts

setup-offline:
	chmod +x scripts/setup_offline.sh
	./scripts/setup_offline.sh
