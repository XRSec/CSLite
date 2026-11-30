.PHONY: all install build-web typecheck dev dev-worker build-scf deploy-worker build-agent build-agent-all build-openwrt-ipk docker-build test clean

NODE ?= node
NPM ?= npm
CARGO ?= cargo
WRANGLER ?= wrangler
TSC := ./node_modules/.bin/tsc
TSX := ./node_modules/.bin/tsx
VITEST := ./node_modules/.bin/vitest

AGENT_VERSION ?= $(shell tr -d '[:space:]' < agent/VERSION 2>/dev/null || echo v1.2.3)
IPK_VERSION := $(patsubst v%,%,$(AGENT_VERSION))
OPENWRT_ARCH ?= x86_64
AGENT_BIN ?=

all: build-web typecheck build-agent

install:
	$(NPM) install

build-web:
	$(NODE) web/build.mjs

typecheck:
	$(TSC) --noEmit
	$(TSC) -p tsconfig.web.json --noEmit

dev: build-web
	$(TSX) watch server/src/entry-node.ts

dev-worker: build-web
	cd server && $(WRANGLER) dev

build-scf: build-web
	bash deploy/scf/build-scf.sh

deploy-worker: build-web
	cd server && $(WRANGLER) deploy

build-agent:
	cd agent-rs && $(CARGO) build --release

build-agent-all:
	mkdir -p dist/agent
	cd agent-rs && $(CARGO) build --release --target x86_64-unknown-linux-musl
	cp agent-rs/target/x86_64-unknown-linux-musl/release/cslite-agent dist/agent/cslite-agent-linux-amd64
	cp agent-rs/target/x86_64-unknown-linux-musl/release/cslite-daemon dist/agent/cslite-daemon-linux-amd64
	cd agent-rs && $(CARGO) build --release --target aarch64-unknown-linux-musl
	cp agent-rs/target/aarch64-unknown-linux-musl/release/cslite-agent dist/agent/cslite-agent-linux-arm64
	cp agent-rs/target/aarch64-unknown-linux-musl/release/cslite-daemon dist/agent/cslite-daemon-linux-arm64
	cd agent-rs && $(CARGO) build --release --target armv7-unknown-linux-musleabihf
	cp agent-rs/target/armv7-unknown-linux-musleabihf/release/cslite-agent dist/agent/cslite-agent-linux-armv7
	cp agent-rs/target/armv7-unknown-linux-musleabihf/release/cslite-daemon dist/agent/cslite-daemon-linux-armv7

build-openwrt-ipk:
	mkdir -p dist/openwrt
	sh agent/openwrt/build-ipk.sh --lite --version "$(IPK_VERSION)" --out "dist/openwrt/cslite-agent-lite_$(IPK_VERSION)_all.ipk"
	@if [ -n "$(AGENT_BIN)" ]; then \
		sh agent/openwrt/build-ipk.sh --full --arch "$(OPENWRT_ARCH)" --bin "$(AGENT_BIN)" --version "$(IPK_VERSION)" --out "dist/openwrt/cslite-agent_$(IPK_VERSION)_$(OPENWRT_ARCH).ipk"; \
	fi

docker-build:
	docker build -t cslite:latest -f deploy/docker/Dockerfile .

test:
	$(NODE) web/build.mjs
	$(TSC) --noEmit
	$(TSC) -p tsconfig.web.json --noEmit
	$(VITEST) run
	cd agent-rs && $(CARGO) test && $(CARGO) test --no-default-features

clean:
	rm -rf dist web/dist deploy/scf/dist server/.wrangler agent-rs/target
