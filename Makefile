.PHONY: help dev test lint migrate build-contracts check-contract-sizes docker-up docker-down replay-events

help:
	@echo "Available commands:"
	@echo "  make help                  - Show this help message"
	@echo "  make dev                   - Start backend and frontend in development mode"
	@echo "  make test                  - Run all tests (backend, frontend, contracts)"
	@echo "  make lint                  - Run linter on all apps"
	@echo "  make migrate               - Run database migrations for the backend"
	@echo "  make build-contracts       - Build all smart contracts"
	@echo "  make check-contract-sizes  - Verify contract WASM binaries are within the 64 KB size budget"
	@echo "  make docker-up             - Start PostgreSQL and Redis via Docker Compose"
	@echo "  make docker-down           - Stop and remove Docker Compose services"
	@echo "  make replay-events         - Replay on-chain contract events to rehydrate DB state (set DRY_RUN=1 for a read-only report)"

dev:
	@echo "==> Starting backend and frontend..."
	npm run dev:backend & npm run dev:frontend

test:
	@echo "==> Running backend tests..."
	npm run test --workspace=apps/backend
	@echo "==> Running frontend tests..."
	npm run test --workspace=apps/frontend || true
	@echo "==> Running contract tests..."
	cargo test

lint:
	@echo "==> Running lint checks..."
	npm run lint --workspace=apps/backend
	npm run lint --workspace=apps/frontend

migrate:
	@echo "==> Running database migrations..."
	npm run migration:run --workspace=apps/backend

build-contracts:
	@echo "==> Building smart contracts..."
	./scripts/build.sh

check-contract-sizes:
	@echo "==> Checking contract WASM sizes (limit: 64 KB)..."
	@MAX_SIZE=65536; \
	found=0; \
	for wasm in target/wasm32-unknown-unknown/release/*.wasm; do \
		if [ ! -f "$$wasm" ]; then continue; fi; \
		found=1; \
		size=$$(wc -c < "$$wasm" | tr -d ' '); \
		echo "$$(basename "$$wasm"): $${size} bytes"; \
		if [ "$$size" -gt "$$MAX_SIZE" ]; then \
			echo "ERROR: $$(basename "$$wasm") exceeds 64 KB ($${size} bytes)"; \
			exit 1; \
		fi; \
	done; \
	if [ "$$found" -eq 0 ]; then \
		echo "ERROR: No contract WASM binaries found. Run 'make build-contracts' first."; \
		exit 1; \
	fi; \
	echo "==> All contract WASM binaries are within the 64 KB limit."

docker-up:
	@echo "==> Starting PostgreSQL and Redis..."
	docker compose up -d postgres redis

docker-down:
	@echo "==> Stopping Docker services..."
	docker compose down

replay-events:
	@echo "==> Replaying on-chain contract events..."
	@if [ "$(DRY_RUN)" = "1" ] || [ "$(DRY_RUN)" = "true" ]; then \
		echo "    (dry-run mode: no database changes will be made)"; \
		npx ts-node scripts/replay-chain-events.ts --dry-run; \
	else \
		npx ts-node scripts/replay-chain-events.ts; \
	fi
