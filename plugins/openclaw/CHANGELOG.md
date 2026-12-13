# Changelog

## [1.0.1](https://github.com/band-ai/band-sdk-typescript/compare/openclaw-channel-band-v1.0.0...openclaw-channel-band-v1.0.1) (2026-12-13)


### Documentation

* add the Band banner and badges to the SDK and OpenClaw READMEs ([#477](https://github.com/band-ai/band-sdk-typescript/issues/477)) ([ba7cc5f](https://github.com/band-ai/band-sdk-typescript/commit/ba7cc5f8e9552e8468f1a4ffac4620cffbf980e6))

## [1.0.0](https://github.com/band-ai/band-sdk-typescript/compare/openclaw-channel-band-v0.4.0...openclaw-channel-band-v1.0.0) (2026-11-09)


### ⚠ BREAKING CHANGES

* **websocket:** PhoenixChannelsTransport drops heartbeatIntervalMs and reconnectAfterMs; connect() now retries a refused boot instead of rejecting at once. A takeover cooldown (429) is waited out.

### Bug Fixes

* **websocket:** let band-sdk-core Session own reconnect decisions ([#383](https://github.com/band-ai/band-sdk-typescript/issues/383)) ([e6e5790](https://github.com/band-ai/band-sdk-typescript/commit/e6e5790be3d85bf1b72db105806eeaef6dd6b8ab))

## [0.4.0](https://github.com/band-ai/band-sdk-typescript/compare/openclaw-channel-band-v0.3.2...openclaw-channel-band-v0.4.0) (2026-10-05)


### ⚠ BREAKING CHANGES

* **runtime:** a turn that does nothing is now reported with core's missing-reply text and marked FAILED in every judged adapter, including `SimpleAdapter` subclasses and `GenericAdapter` handlers. A custom adapter's own notices (prompts, busy or status text) should use `sendNotice` and `tools.turn.settle()`; a post through `sendMessage` / `deliverReply` counts as the turn's reply. A custom tool counts as `observe` unless it declares `effect`. ACP and OpenCode no longer post the model's closing text after it already replied, and OpenCode's filler is gone. `AdapterToolsProtocol` gains `sendNotice`. The base prompt teaches `band_no_reply`.

### Features

* add [@band-ai](https://github.com/band-ai) dual-publish support ([#22](https://github.com/band-ai/band-sdk-typescript/issues/22)) ([ada247f](https://github.com/band-ai/band-sdk-typescript/commit/ada247fb13d48385d787388b1cd57cbb7891a2df))
* **claude-code:** add the Band Claude Code channel plugin (INT-1664) ([#305](https://github.com/band-ai/band-sdk-typescript/issues/305)) ([48a2a11](https://github.com/band-ai/band-sdk-typescript/commit/48a2a1161a1f76b10a5ceb1d45cf616a09a9a2f9))


### Bug Fixes

* **runtime:** judge every turn with core's turn-outcome rule and add band_no_reply (INT-1672) ([#306](https://github.com/band-ai/band-sdk-typescript/issues/306)) ([4c79610](https://github.com/band-ai/band-sdk-typescript/commit/4c79610715b4f48bfc4f072407dcbf6454d383a8))

## [0.3.2](https://github.com/band-ai/band-sdk-typescript/compare/openclaw-channel-band-v0.3.1...openclaw-channel-band-v0.3.2) (2026-09-27)


### Bug Fixes

* **adapters:** surface Band ACP server failures to clients (INT-1560) ([#253](https://github.com/band-ai/band-sdk-typescript/issues/253)) ([94fbdc9](https://github.com/band-ai/band-sdk-typescript/commit/94fbdc9eb64d46e55ab8340cf629bd1d131251a2))

## [0.3.1](https://github.com/band-ai/band-sdk-typescript/compare/openclaw-channel-band-v0.3.0...openclaw-channel-band-v0.3.1) (2026-09-22)


### Bug Fixes

* **openclaw:** abort NemoClaw wasm repair on empty extract ([f14e5fa](https://github.com/band-ai/band-sdk-typescript/commit/f14e5fa9110ccdfd48cf7e2e623f999bc0ff8f9d))
* **openclaw:** address cycle-2 packaging and docs review ([0200a19](https://github.com/band-ai/band-sdk-typescript/commit/0200a199b64b2a0b02ea13ac740bf4ccd42828b6))
* **openclaw:** align band-sdk-core with main and repair lockfile ([0dc8036](https://github.com/band-ai/band-sdk-typescript/commit/0dc8036d74e55c55709031028950b7eea283e48f))
* **openclaw:** close packaging gaps from code review ([216b0c9](https://github.com/band-ai/band-sdk-typescript/commit/216b0c9681befe02b0db9b36d68106accec2f090))
* **openclaw:** harden wasm copy gates and NemoClaw install docs ([3aa96d5](https://github.com/band-ai/band-sdk-typescript/commit/3aa96d5eca62a7b9ac13923ef4f66b02d72313ec))
* **openclaw:** package WASM asset and align NemoClaw docs ([ac3b74e](https://github.com/band-ai/band-sdk-typescript/commit/ac3b74e81f95b224bfd53299ebeb3d3732ad5336))
* **openclaw:** restore nemoclaw files dropped by mistake ([3baef17](https://github.com/band-ai/band-sdk-typescript/commit/3baef176a774ba7a0bb889dffcd33bd901bbe02a))
* **openclaw:** stamp core version and harden NemoClaw repair ([ce14bfc](https://github.com/band-ai/band-sdk-typescript/commit/ce14bfc75509980e8e2987e2ca54f9bf932228c3))


### Documentation

* **openclaw:** drop stale NemoClaw example artifacts ([5b35991](https://github.com/band-ai/band-sdk-typescript/commit/5b359911180bd0b37e07834368e18a9a378cde20))
* **openclaw:** fix nemoclaw example's stale Band policy preset ([fcd3eb1](https://github.com/band-ai/band-sdk-typescript/commit/fcd3eb179b4d350c16332399322f850f162b4aed))

## [0.3.0](https://github.com/band-ai/band-sdk-typescript/compare/openclaw-channel-band-v0.2.1...openclaw-channel-band-v0.3.0) (2026-09-17)


### ⚠ BREAKING CHANGES

* **sdk:** public zod-typed surfaces (CustomToolDef.schema, the exported payload schemas) are now zod 4 types; consumers passing zod 3 schemas must upgrade to zod 4.

### Features

* **sdk:** validate inbound events with core ([8079af6](https://github.com/band-ai/band-sdk-typescript/commit/8079af699b01c88ce102ce9662318bd2355e3eb1))


### Bug Fixes

* **openclaw:** guard Core room id passthrough ([2fbbacc](https://github.com/band-ai/band-sdk-typescript/commit/2fbbacc2ec2126d27cd72fba8097b631c808ec6c))
* **openclaw:** update for openclaw 2026.9.4 ([#216](https://github.com/band-ai/band-sdk-typescript/issues/216)) ([61c21de](https://github.com/band-ai/band-sdk-typescript/commit/61c21deab650d1e882793d550dc7959d68fb907f))
* **sdk:** migrate from zod 3 to zod 4 ([#164](https://github.com/band-ai/band-sdk-typescript/issues/164)) ([c206564](https://github.com/band-ai/band-sdk-typescript/commit/c206564fe4e81301c2abff9014a208872dd5fa50))

## [0.2.1](https://github.com/band-ai/band-sdk-typescript/compare/openclaw-channel-band-v0.2.0...openclaw-channel-band-v0.2.1) (2026-09-07)


### Features

* **runtime:** integrate RoomRoster into the TypeScript room lifecycle ([#177](https://github.com/band-ai/band-sdk-typescript/issues/177)) ([aa3a5f0](https://github.com/band-ai/band-sdk-typescript/commit/aa3a5f0d0378ead7b0c3aa823f525abe857d735e))

## [0.2.0](https://github.com/band-ai/band-sdk-typescript/compare/openclaw-channel-band-v0.1.11...openclaw-channel-band-v0.2.0) (2026-09-01)


### ⚠ BREAKING CHANGES

* **sdk:** LinearThenvoiBridgeConfig → LinearBandBridgeConfig, LinearThenvoiBridgeDeps → LinearBandBridgeDeps (field thenvoiRest → bandRest). LinearThenvoiExampleRestApi → LinearBandExampleRestApi.

### Features

* **sdk:** rename Thenvoi SDK surfaces to Band ([#150](https://github.com/band-ai/band-sdk-typescript/issues/150)) ([3173431](https://github.com/band-ai/band-sdk-typescript/commit/3173431029c8938158af17d3523e484d62aeedb5))

## [0.1.11](https://github.com/band-ai/band-sdk-typescript/compare/openclaw-channel-band-v0.1.10...openclaw-channel-band-v0.1.11) (2026-08-09)


### Bug Fixes

* **release:** point package repository URLs at band-ai/band-sdk-typescript ([#154](https://github.com/band-ai/band-sdk-typescript/issues/154)) ([09acead](https://github.com/band-ai/band-sdk-typescript/commit/09acead90200c7904eb8ba81aa4fe0e196ad6031))

## [0.1.10](https://github.com/thenvoi/thenvoi-sdk-typescript/compare/openclaw-channel-band-v0.1.9...openclaw-channel-band-v0.1.10) (2026-07-14)


### Features

* Int 876 agentruntime backlog drain ([#125](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/125)) ([ef23247](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/ef23247d522b5a18b18333ca5506487fd7596368))
* Int 876 agentruntime backlog drain ([#125](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/125)) ([6dec7ac](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/6dec7ac473c7db7de931be548ea59c0d918979c5))


### Bug Fixes

* **openclaw:** address PR review feedback on backlog-drain transport ([f213724](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/f2137246ee436c43f79539e8aebff9c73e25a053))
* **openclaw:** drain Band backlog via AgentRuntime instead of RoomPresence ([7446c1b](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/7446c1b0a0a7d2ec0cc7a66dbe1012cbfa1eac6e))
* **openclaw:** drain Band backlog via AgentRuntime instead of RoomPresence ([89c67bf](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/89c67bf5eb517467b9c7bdce16e0121ecbdb564c))
* **openclaw:** drop local processed-message dedup store, ban ticket refs in code ([f0daa73](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/f0daa730f67ac20bf78d03504262ba5c965352c8))
* **openclaw:** drop noisy debug/info SDK log forwarding, keep warn/error ([3fb54b7](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/3fb54b701ec45f89b8ea772a84c40c0d6a45459a))
* **openclaw:** unblock stuck Band message backlog via markProcessing + local dedup ([9acc62c](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/9acc62cf7e0743c5eb03f8770f348c457cec3ee3))

## [0.1.9](https://github.com/thenvoi/thenvoi-sdk-typescript/compare/openclaw-channel-band-v0.1.8...openclaw-channel-band-v0.1.9) (2026-06-18)


### Bug Fixes

* **openclaw:** improve mention resolution and add Band install script ([#116](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/116)) ([aee284e](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/aee284ec39b88add662205b9b66865e704b734bc))

## [0.1.8](https://github.com/thenvoi/thenvoi-sdk-typescript/compare/openclaw-channel-band-v0.1.7...openclaw-channel-band-v0.1.8) (2026-06-17)


### Features

* add [@band-ai](https://github.com/band-ai) dual-publish support ([#22](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/22)) ([ada247f](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/ada247fb13d48385d787388b1cd57cbb7891a2df))
* **openclaw:** Band channel plugin rewrite + inter-channel messaging ([#89](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/89)) ([070d3df](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/070d3df35756d3f609c8f50f4036f5d585aa7b13))
* **openclaw:** move OpenClaw channel into monorepo ([#16](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/16)) ([e0cee66](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/e0cee668046e52684d7e697b729bb7522ff8526f))


### Bug Fixes

* **openclaw:** log dropped reply when account is not connected ([#110](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/110)) ([e149569](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/e1495698a359cadc5dfe3072f1da31c9e13117fa))

## [0.1.7](https://github.com/thenvoi/thenvoi-sdk-typescript/compare/openclaw-channel-thenvoi-v0.1.6...openclaw-channel-thenvoi-v0.1.7) (2026-06-17)


### Bug Fixes

* **openclaw:** log dropped reply when account is not connected ([#110](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/110)) ([e149569](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/e1495698a359cadc5dfe3072f1da31c9e13117fa))

## [0.1.6](https://github.com/thenvoi/thenvoi-sdk-typescript/compare/openclaw-channel-thenvoi-v0.1.5...openclaw-channel-thenvoi-v0.1.6) (2026-06-17)


### Features

* **openclaw:** Band channel plugin rewrite + inter-channel messaging ([#89](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/89)) ([070d3df](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/070d3df35756d3f609c8f50f4036f5d585aa7b13))

## [0.1.5](https://github.com/thenvoi/thenvoi-sdk-typescript/compare/openclaw-channel-thenvoi-v0.1.4...openclaw-channel-thenvoi-v0.1.5) (2026-03-31)


### Features

* add [@band-ai](https://github.com/band-ai) dual-publish support ([#22](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/22)) ([ada247f](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/ada247fb13d48385d787388b1cd57cbb7891a2df))
