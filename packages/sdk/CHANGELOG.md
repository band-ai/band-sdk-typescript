# Changelog


## [4.1.1](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v4.1.0...sdk-v4.1.1) (2026-12-29)


### Bug Fixes

* **adapters:** free a disconnected editor's ACP session and route by the shown mode ([#520](https://github.com/band-ai/band-sdk-typescript/issues/520)) ([3ac9899](https://github.com/band-ai/band-sdk-typescript/commit/3ac9899886569314814d2db75eff87b3f171c577))
* **adapters:** keep the room history until Codex accepts a turn ([#512](https://github.com/band-ai/band-sdk-typescript/issues/512)) ([68600c5](https://github.com/band-ai/band-sdk-typescript/commit/68600c579a355740a701d8ac208f9af356973923))
* **adapters:** stop OpenCode without waiting out a retry backoff ([#509](https://github.com/band-ai/band-sdk-typescript/issues/509)) ([7a8baf5](https://github.com/band-ai/band-sdk-typescript/commit/7a8baf5ab999c224b24a126df44312abdf617847))
* **adapters:** strip Letta mentions and trailing slashes in linear time ([#522](https://github.com/band-ai/band-sdk-typescript/issues/522)) ([4cd5e0f](https://github.com/band-ai/band-sdk-typescript/commit/4cd5e0f473c9d3ff9681e3c628b3fd3dcf8f6f41))
* **linear:** keep rooms, sessions and cancellations when events overlap ([#513](https://github.com/band-ai/band-sdk-typescript/issues/513)) ([d26edf7](https://github.com/band-ai/band-sdk-typescript/commit/d26edf79ce4c30835bdd3518de3ac93e594df1c2))

## [4.1.0](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v4.0.1...sdk-v4.1.0) (2026-12-28)


### Features

* **adapters:** add TrueForge adapter and EKS example ([#506](https://github.com/band-ai/band-sdk-typescript/issues/506)) ([2183393](https://github.com/band-ai/band-sdk-typescript/commit/21833938d8a312a0d9cf70b03be687b0e1a0628f))


### Bug Fixes

* **adapters:** trust the Cursor room workspace; baseline reads the owner's organization ([#499](https://github.com/band-ai/band-sdk-typescript/issues/499)) ([55b6c30](https://github.com/band-ai/band-sdk-typescript/commit/55b6c30568f7c0ebc4321a2c516ed42c18e7ab51))

## [4.0.1](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v4.0.0...sdk-v4.0.1) (2026-12-13)


### Documentation

* **sdk:** link the npm page to the Band docs ([#479](https://github.com/band-ai/band-sdk-typescript/issues/479)) ([ae589eb](https://github.com/band-ai/band-sdk-typescript/commit/ae589ebc6c51738ff4e6527746a214b145a3f526))

## [4.0.0](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v3.0.0...sdk-v4.0.0) (2026-11-27)


### ⚠ BREAKING CHANGES

* **adapters:** remove the Kiro ACP adapter ([#460](https://github.com/band-ai/band-sdk-typescript/issues/460))

### Features

* **adapters:** remove the Kiro ACP adapter ([#460](https://github.com/band-ai/band-sdk-typescript/issues/460)) ([b00e716](https://github.com/band-ai/band-sdk-typescript/commit/b00e716dd7125bc7d80ba651d62357ff588a2e32))

## [3.0.0](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v2.3.0...sdk-v3.0.0) (2026-11-24)


### ⚠ BREAKING CHANGES

* **runtime:** the turn journal format is v2: files stand at <journalDir>/<sha256(agentId)>/<sha256(platformIdentity)>/<sha256(roomId)>.jsonl and every record and header carries the room. Users of 2.2.0 who set sessionConfig.journalDir must run the exported migrateTurnJournals with apply: true and a binding ({sourceFile, roomId, sourceSha256, platformIdentity, provenance}) for every legacy file before starting; unbound v1 files refuse the start.

### Features

* **runtime:** durably settle turn replies, keeping what a restart cannot confirm unsettled ([#443](https://github.com/band-ai/band-sdk-typescript/issues/443)) ([4d99aa0](https://github.com/band-ai/band-sdk-typescript/commit/4d99aa0040e0402b9a227f6ff50b6f196ed431ad))
* **sdk:** publish a keyed send at most once, admitted on raw operation-id presence ([#444](https://github.com/band-ai/band-sdk-typescript/issues/444)) ([6007bf0](https://github.com/band-ai/band-sdk-typescript/commit/6007bf00eb2e396263b081261cdd5a58c308554e))

## [2.3.0](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v2.2.0...sdk-v2.3.0) (2026-11-23)


### Features

* **adapters:** run Claude rooms under the CLI's own auto review ([#448](https://github.com/band-ai/band-sdk-typescript/issues/448)) ([035f9d0](https://github.com/band-ai/band-sdk-typescript/commit/035f9d03bdb6f16ce5a376ceacc48a8a3561aebd))
* **adapters:** send ACP session settings as _meta, and bind the session mode ([#438](https://github.com/band-ai/band-sdk-typescript/issues/438)) ([fdac71c](https://github.com/band-ai/band-sdk-typescript/commit/fdac71cb9ca87d77535bf3d453878189add62ad6))
* **adapters:** send ACP session settings as _meta, and bind the session mode ([#450](https://github.com/band-ai/band-sdk-typescript/issues/450)) ([f9b1229](https://github.com/band-ai/band-sdk-typescript/commit/f9b1229c8a76fafd394960eb9046cd77449aeb1d))
* **runtime:** page a room's history newest first, pinning the turn's message ([#442](https://github.com/band-ai/band-sdk-typescript/issues/442)) ([420f86a](https://github.com/band-ai/band-sdk-typescript/commit/420f86a1d418f0757c18b31a61ddfe58ec92710c))


### Bug Fixes

* **adapters:** close an ACP session the agent rejected on its first prompt ([#453](https://github.com/band-ai/band-sdk-typescript/issues/453)) ([3f44444](https://github.com/band-ai/band-sdk-typescript/commit/3f44444ab2fafbcd967e7a9a1bc9daf6ea9920bd))
* **adapters:** preserve cancellation across OpenCode session startup ([#454](https://github.com/band-ai/band-sdk-typescript/issues/454)) ([a7f210c](https://github.com/band-ai/band-sdk-typescript/commit/a7f210c31f5ddecb2d7dc0792184c68c112fbed0))
* **adapters:** refuse server requests from another thread or turn ([#455](https://github.com/band-ai/band-sdk-typescript/issues/455)) ([125a6ec](https://github.com/band-ai/band-sdk-typescript/commit/125a6ec13188ec0525e22640e8684b9c118aa541))
* **adapters:** replay a room's history after a dropped restored ACP session ([#451](https://github.com/band-ai/band-sdk-typescript/issues/451)) ([50f251e](https://github.com/band-ai/band-sdk-typescript/commit/50f251ed541f5c16dbc3364e116b438c1541f229))
* **adapters:** retire the ACP connection when a cancelled session setup times out ([#452](https://github.com/band-ai/band-sdk-typescript/issues/452)) ([5241176](https://github.com/band-ai/band-sdk-typescript/commit/5241176b3e6937df677bb78c3262d1475c463d8f))
* **runtime:** drop control signals addressed to one execution ([#441](https://github.com/band-ai/band-sdk-typescript/issues/441)) ([c84cb36](https://github.com/band-ai/band-sdk-typescript/commit/c84cb36bc5365700ef4a3dd5eaff332a46ea63a8))

## [2.2.0](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v2.1.0...sdk-v2.2.0) (2026-11-15)


### Features

* **adapters:** run OMP over its native RPC mode, one process per room ([#414](https://github.com/band-ai/band-sdk-typescript/issues/414)) ([76471e5](https://github.com/band-ai/band-sdk-typescript/commit/76471e5bef48dea9f794eb0f9c329a7a5a8abac8))
* **adapters:** run the installed Claude CLI with turn-scoped tools ([#426](https://github.com/band-ai/band-sdk-typescript/issues/426)) ([741ec8e](https://github.com/band-ai/band-sdk-typescript/commit/741ec8e7afe463d091fd22dcb52e54823c9cdcd4))
* **agent:** allow and deny rooms while the agent runs ([#410](https://github.com/band-ai/band-sdk-typescript/issues/410)) ([45a7ec1](https://github.com/band-ai/band-sdk-typescript/commit/45a7ec18dd428f660d9a2523c1284f8b4252e999))
* **agent:** report turns, tools, approvals, rooms and link locally ([#407](https://github.com/band-ai/band-sdk-typescript/issues/407)) ([d67d9d9](https://github.com/band-ai/band-sdk-typescript/commit/d67d9d90337f48fcb52c3d76d32f95ad74b89ac0))
* **agent:** report what a warm room's agent said about itself on room.ready ([#415](https://github.com/band-ai/band-sdk-typescript/issues/415)) ([8bf2c3a](https://github.com/band-ai/band-sdk-typescript/commit/8bf2c3a1738ae853737c95f84c49be5c51f2f215))
* **runtime:** honour Band's agent.control stop, play and interrupt ([#423](https://github.com/band-ai/band-sdk-typescript/issues/423)) ([57df2c4](https://github.com/band-ai/band-sdk-typescript/commit/57df2c4fe88c1a73e23e6999f7dff1b2d1c84b58))
* **runtime:** journal turn ends so a restart does not answer again ([#413](https://github.com/band-ai/band-sdk-typescript/issues/413)) ([526e99d](https://github.com/band-ai/band-sdk-typescript/commit/526e99dad8ed7b5d1b859e49eaa29669a4405020))
* **runtime:** page the agent's room context, as the Python SDK does ([#408](https://github.com/band-ai/band-sdk-typescript/issues/408)) ([221ad55](https://github.com/band-ai/band-sdk-typescript/commit/221ad5558668ca3a1d43424629a16e12891fe458))
* **runtime:** read a room back before resending an uncertain message post ([#424](https://github.com/band-ai/band-sdk-typescript/issues/424)) ([498aa25](https://github.com/band-ai/band-sdk-typescript/commit/498aa252b99715743a1fb6dbef1696425fccd240))


### Bug Fixes

* **adapters:** pass room tools to host tools on room-scoped servers ([#409](https://github.com/band-ai/band-sdk-typescript/issues/409)) ([6624971](https://github.com/band-ai/band-sdk-typescript/commit/662497138806363e79daffeebb41d6c990ebb267))
* **sdk:** give Letta peers' /context messages as input and prove recall uses /context ([#422](https://github.com/band-ai/band-sdk-typescript/issues/422)) ([4252d73](https://github.com/band-ai/band-sdk-typescript/commit/4252d73603241701933a5fce85c812df142a6735))

## [2.1.0](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v2.0.1...sdk-v2.1.0) (2026-11-10)


### Features

* **adapters:** let ACP and Claude SDK adapters expose board and task tools ([#406](https://github.com/band-ai/band-sdk-typescript/issues/406)) ([d477c46](https://github.com/band-ai/band-sdk-typescript/commit/d477c46b330b68d1a7eefb64835f0f7c514fb685))
* **agent:** cancel a running ACP turn without resetting its session ([#405](https://github.com/band-ai/band-sdk-typescript/issues/405)) ([5ef2c47](https://github.com/band-ai/band-sdk-typescript/commit/5ef2c475dea47d6ed60e9415755cff425618ccc3))

## [2.0.1](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v2.0.0...sdk-v2.0.1) (2026-11-09)


### Bug Fixes

* end the WebSocket session when an upgrade is refused with 401 ([#403](https://github.com/band-ai/band-sdk-typescript/issues/403)) ([4e8931c](https://github.com/band-ai/band-sdk-typescript/commit/4e8931c2a5e6fa6d40a8c5a8dc33999073342522))

## [2.0.0](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v1.0.0...sdk-v2.0.0) (2026-11-09)


### ⚠ BREAKING CHANGES

* **websocket:** PhoenixChannelsTransport drops heartbeatIntervalMs and reconnectAfterMs; connect() now retries a refused boot instead of rejecting at once. A takeover cooldown (429) is waited out.

### Features

* **runtime:** share Core round policy and turn completion ([#392](https://github.com/band-ai/band-sdk-typescript/issues/392)) ([0697565](https://github.com/band-ai/band-sdk-typescript/commit/06975650bae12897189d4bdce20fa89c7fad0e27))


### Bug Fixes

* **adapters:** end LangGraph's built-in tool loop on a landed decline ([#391](https://github.com/band-ai/band-sdk-typescript/issues/391)) ([944c68b](https://github.com/band-ai/band-sdk-typescript/commit/944c68b06b3e4b2cb5d21e48cc0af856578fd817))
* **adapters:** end the google-adk tool loop on decline and cap its rounds ([#382](https://github.com/band-ai/band-sdk-typescript/issues/382)) ([8ab1d12](https://github.com/band-ai/band-sdk-typescript/commit/8ab1d12694978d08a146da9624ddeaf21dd194e6))
* **adapters:** hold a room's other work until a handed-back turn really ends ([#389](https://github.com/band-ai/band-sdk-typescript/issues/389)) ([6ca3a0e](https://github.com/band-ai/band-sdk-typescript/commit/6ca3a0e79ca60190e7733e86dfd57b10d654d94c))
* **adapters:** replay Gemini thought signatures and end tool loop on no-reply ([#379](https://github.com/band-ai/band-sdk-typescript/issues/379)) ([e16e2ab](https://github.com/band-ai/band-sdk-typescript/commit/e16e2abd21701784ae96572ebea0637664907982))
* **adapters:** tell a reply that lost an OpenCode ask it is no longer pending ([#390](https://github.com/band-ai/band-sdk-typescript/issues/390)) ([fa5c2a6](https://github.com/band-ai/band-sdk-typescript/commit/fa5c2a66b8a11e79a7a56e693516872d738b3ffb))
* **runtime:** give up on a failed /messages/next head so catch-up moves past it ([#388](https://github.com/band-ai/band-sdk-typescript/issues/388)) ([34530ba](https://github.com/band-ai/band-sdk-typescript/commit/34530ba788be3e71984a714e98211f2ab12cdc2c))
* **websocket:** let band-sdk-core Session own reconnect decisions ([#383](https://github.com/band-ai/band-sdk-typescript/issues/383)) ([e6e5790](https://github.com/band-ai/band-sdk-typescript/commit/e6e5790be3d85bf1b72db105806eeaef6dd6b8ab))


### Reverts

* run the OpenCode baseline on Anthropic again ([#387](https://github.com/band-ai/band-sdk-typescript/issues/387)) ([9e8133f](https://github.com/band-ai/band-sdk-typescript/commit/9e8133f9ed4e1f81f2d75c2b2396e075641ab07d))

## [1.0.0](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.6.0...sdk-v1.0.0) (2026-10-30)


### ⚠ BREAKING CHANGES

* **runtime:** AgentConfig.autoSubscribeExistingRooms defaults to true. An agent that never set it now joins every room it already belongs to at startup and after a reconnect, and may answer pending messages there. Pass agentConfig: { autoSubscribeExistingRooms: false } to keep the 0.x behavior, or a roomFilter to join only some rooms.

### Features

* **adapters:** observe activity from provider event streams ([#348](https://github.com/band-ai/band-sdk-typescript/issues/348)) ([947074e](https://github.com/band-ai/band-sdk-typescript/commit/947074e4e05622a719add08c675e050a4e9933a9))
* **adapters:** report ACP and Cursor tool calls and human decisions ([#354](https://github.com/band-ai/band-sdk-typescript/issues/354)) ([ce5c0cd](https://github.com/band-ai/band-sdk-typescript/commit/ce5c0cd60ca9ef155c0ed0e959579913f37693e6))
* **adapters:** report Claude native tool and compaction activity ([#345](https://github.com/band-ai/band-sdk-typescript/issues/345)) ([d6b94db](https://github.com/band-ai/band-sdk-typescript/commit/d6b94db5683e1bc67b7e54f5b62c3d30b7b0f95a))
* **adapters:** report OpenCode parts and human decisions per turn ([#355](https://github.com/band-ai/band-sdk-typescript/issues/355)) ([b518aec](https://github.com/band-ai/band-sdk-typescript/commit/b518aec5fdaaca2a22332999051e5ade17a605bc))
* **claude-code:** Band only with its channel; ask which agent at every start ([#320](https://github.com/band-ai/band-sdk-typescript/issues/320)) ([696702a](https://github.com/band-ai/band-sdk-typescript/commit/696702a8fd4481d94c7b8d5feb6342e01d092eff))
* **claude-code:** reply-first Band toolkit with rules-only instructions ([#319](https://github.com/band-ai/band-sdk-typescript/issues/319)) ([968c01f](https://github.com/band-ai/band-sdk-typescript/commit/968c01f493c3ba56ede0e5e3aaf46146c92bb3ae))
* **claude-code:** suggest reachable agents as MCP resources ([#322](https://github.com/band-ai/band-sdk-typescript/issues/322)) ([64dab84](https://github.com/band-ai/band-sdk-typescript/commit/64dab845a97611b5da2ac4c04ceeee00531d964a))
* **runtime:** maintain boolean working state through execution lifetimes ([#342](https://github.com/band-ai/band-sdk-typescript/issues/342)) ([e4d63ad](https://github.com/band-ai/band-sdk-typescript/commit/e4d63add31e95761264a23b8b48bd7235380370b))
* **runtime:** rejoin existing rooms by default ([#368](https://github.com/band-ai/band-sdk-typescript/issues/368)) ([022c610](https://github.com/band-ai/band-sdk-typescript/commit/022c610c9e92e8bf0f42ae5ea87175295fa20811))
* **runtime:** report scoped activity with compatible delivery ([#347](https://github.com/band-ai/band-sdk-typescript/issues/347)) ([3696294](https://github.com/band-ai/band-sdk-typescript/commit/36962947cb1d854f13e048f67e29b6c0df7ff291))
* **sdk:** add room, peer, context and activity ops ([#318](https://github.com/band-ai/band-sdk-typescript/issues/318)) ([ee6843d](https://github.com/band-ai/band-sdk-typescript/commit/ee6843d6ad44abdc93397b3a506492b611c662d7))
* **sdk:** MCP stdio server that starts empty and grows tools and resources ([#317](https://github.com/band-ai/band-sdk-typescript/issues/317)) ([4b1cd94](https://github.com/band-ai/band-sdk-typescript/commit/4b1cd943c8a93060f4285030484caa37aefc9f6a))
* **sdk:** room board tools under core names, listed by the Claude Code plugin ([#321](https://github.com/band-ai/band-sdk-typescript/issues/321)) ([eeb3e7f](https://github.com/band-ai/band-sdk-typescript/commit/eeb3e7f301c8c29ff0c200741f9638025dbd6bca))
* **websocket:** observe optional topic lifecycle without blocking recovery ([#346](https://github.com/band-ai/band-sdk-typescript/issues/346)) ([2246db8](https://github.com/band-ai/band-sdk-typescript/commit/2246db82c92d58e8f2ea1edb775318c04fabee38))


### Bug Fixes

* **adapters:** default Gemini models to gemini-2.5-flash-lite ([#338](https://github.com/band-ai/band-sdk-typescript/issues/338)) ([49c68b1](https://github.com/band-ai/band-sdk-typescript/commit/49c68b19ae5142140c33efab700ef708673422b2))
* **deps:** cap the ACP and A2A peer ranges below their breaking majors ([#370](https://github.com/band-ai/band-sdk-typescript/issues/370)) ([57788d9](https://github.com/band-ai/band-sdk-typescript/commit/57788d9acbea49db68d8542534e38a9fbbdb6b53))
* repair live baseline failures and report complete nightly results ([#315](https://github.com/band-ai/band-sdk-typescript/issues/315)) ([76cf5f4](https://github.com/band-ai/band-sdk-typescript/commit/76cf5f4c8d48ab6f620ffbb0b1c032de0dbfcec4))
* **sdk:** enable LangGraph baseline and update Gemini default ([#340](https://github.com/band-ai/band-sdk-typescript/issues/340)) ([a1b4816](https://github.com/band-ai/band-sdk-typescript/commit/a1b4816c6fa2f992d1c92e707c0389a67d31e2f0))
* **tests:** refuse task subjects longer than 512 characters ([#337](https://github.com/band-ai/band-sdk-typescript/issues/337)) ([ce91f08](https://github.com/band-ai/band-sdk-typescript/commit/ce91f08f8ad351f0a53f55c1ab3f6b67b121b0a9))


### Miscellaneous Chores

* **sdk:** release 1.0.0 ([#313](https://github.com/band-ai/band-sdk-typescript/issues/313)) ([5d7f491](https://github.com/band-ai/band-sdk-typescript/commit/5d7f491d7cf034346c6c23c430a53cadcd6a1f91))

## [0.6.0](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.5.0...sdk-v0.6.0) (2026-10-05)


### ⚠ BREAKING CHANGES

* **runtime:** a turn that does nothing is now reported with core's missing-reply text and marked FAILED in every judged adapter, including `SimpleAdapter` subclasses and `GenericAdapter` handlers. A custom adapter's own notices (prompts, busy or status text) should use `sendNotice` and `tools.turn.settle()`; a post through `sendMessage` / `deliverReply` counts as the turn's reply. A custom tool counts as `observe` unless it declares `effect`. ACP and OpenCode no longer post the model's closing text after it already replied, and OpenCode's filler is gone. `AdapterToolsProtocol` gains `sendNotice`. The base prompt teaches `band_no_reply`.
* **adapters:** ACP TCP transports are removed (host/port, ACPClientTcpOptions, CopilotACPTcpOptions). cwd is now the root of each room's workspace, <cwd>/.band-workspaces/<roomId>; workspaceForRoom must return an absolute path, is created and claimed, and cannot be combined with cwd. connectionFactory is called once per room process with that room's workspace. CodexFactory is now ({ roomId, cwd }) => Promise<CodexClientLike> and is called once per room. Agent processes start on a room's first message, not in onStarted. The protected ACP/Cursor hooks moved to unexported per-room engines, so overriding them on the public class has no effect.

### Features

* **adapters:** run one agent process and workspace per room ([#282](https://github.com/band-ai/band-sdk-typescript/issues/282)) ([02e194f](https://github.com/band-ai/band-sdk-typescript/commit/02e194f89f537247271092e374c3d8ac56f06aba))
* **adapters:** support portable custom tool effects in LangGraph and ClaudeSDK ([#309](https://github.com/band-ai/band-sdk-typescript/issues/309)) ([99ac0ea](https://github.com/band-ai/band-sdk-typescript/commit/99ac0ea2330d6a239d2a8f2958e9a6801e21c5a9))
* **claude-code:** add the Band Claude Code channel plugin (INT-1664) ([#305](https://github.com/band-ai/band-sdk-typescript/issues/305)) ([48a2a11](https://github.com/band-ai/band-sdk-typescript/commit/48a2a1161a1f76b10a5ceb1d45cf616a09a9a2f9))
* **claude-code:** let each Claude Code session connect as a different Band agent (INT-1676) ([#307](https://github.com/band-ai/band-sdk-typescript/issues/307)) ([330c66e](https://github.com/band-ai/band-sdk-typescript/commit/330c66eeb25c21333211f4086168f3c8531ab463))
* **claude-code:** use Band tools in any of the agent's rooms (INT-1682) ([#310](https://github.com/band-ai/band-sdk-typescript/issues/310)) ([6167dd6](https://github.com/band-ai/band-sdk-typescript/commit/6167dd6b34c8740df557800a1d65e8ddeff58473))
* **sdk:** add BandMcpStdioServer.stopped and export commandWords (INT-1662) ([#303](https://github.com/band-ai/band-sdk-typescript/issues/303)) ([7075cec](https://github.com/band-ai/band-sdk-typescript/commit/7075cece8cf7ddb379de4e624d489cec5a3b671c))
* **sdk:** add capabilities, instructions and notify to BandMcpStdioServer (INT-1654) ([#299](https://github.com/band-ai/band-sdk-typescript/issues/299)) ([f457a02](https://github.com/band-ai/band-sdk-typescript/commit/f457a02dacda10f67b1af98a0002e268979d5724))


### Bug Fixes

* **adapters:** a failed ACP turn retires only its room's process and Band access ([#284](https://github.com/band-ai/band-sdk-typescript/issues/284)) ([33f2465](https://github.com/band-ai/band-sdk-typescript/commit/33f2465d02d6a1fa5bc2e2bc176f557bccc245f8))
* **adapters:** attribute Cursor extension calls to their room, drop the cross-room lock ([#285](https://github.com/band-ai/band-sdk-typescript/issues/285)) ([752b6e6](https://github.com/band-ai/band-sdk-typescript/commit/752b6e6081f3ee6f2c3ea72162acb668b48ac41e))
* **adapters:** make cursor-acp work headless in CI (INT-1628) ([#298](https://github.com/band-ai/band-sdk-typescript/issues/298)) ([5a54484](https://github.com/band-ai/band-sdk-typescript/commit/5a54484db4a2a9e0950f2a815f743f7609a418b7))
* **adapters:** own OpenCode's client and MCP backend from the moment they start ([#288](https://github.com/band-ai/band-sdk-typescript/issues/288)) ([f8104f2](https://github.com/band-ai/band-sdk-typescript/commit/f8104f2d58328d18b5e1ad18c433f128a4e7381e))
* **adapters:** pin each ACP room's Band MCP backend to its room (INT-1637) ([#297](https://github.com/band-ai/band-sdk-typescript/issues/297)) ([57e51fe](https://github.com/band-ai/band-sdk-typescript/commit/57e51fea5513a86458a79d34fcd327fa9ecd04bc))
* **adapters:** report a missing ACP agent binary in the room instead of crashing ([#281](https://github.com/band-ai/band-sdk-typescript/issues/281)) ([8794987](https://github.com/band-ai/band-sdk-typescript/commit/879498780046be2b476facf4f26328fd7b5bc2ef))
* **adapters:** report Google ADK model error events as failed turns (INT-1633) ([#294](https://github.com/band-ai/band-sdk-typescript/issues/294)) ([31d8ac2](https://github.com/band-ai/band-sdk-typescript/commit/31d8ac226d4fa506d9a79bd203f8e52b31ff15d5))
* **ci:** report the nightly live baseline to the integrations team (INT-1626) ([#289](https://github.com/band-ai/band-sdk-typescript/issues/289)) ([755226d](https://github.com/band-ai/band-sdk-typescript/commit/755226d384f640b7b0756c813040e132a94a5736))
* **ci:** run the Copilot baseline lane on a model that calls its tools (INT-1634) ([#296](https://github.com/band-ai/band-sdk-typescript/issues/296)) ([b4d0731](https://github.com/band-ai/band-sdk-typescript/commit/b4d0731908298fc99063c50e5530ad38268d64f4))
* **mcp:** publish Band tool parameter descriptions over MCP (INT-1632) ([#293](https://github.com/band-ai/band-sdk-typescript/issues/293)) ([24e9762](https://github.com/band-ai/band-sdk-typescript/commit/24e9762e3e1c3e384a9f953cf0aad66f0930283d))
* **runtime:** judge every turn with core's turn-outcome rule and add band_no_reply (INT-1672) ([#306](https://github.com/band-ai/band-sdk-typescript/issues/306)) ([4c79610](https://github.com/band-ai/band-sdk-typescript/commit/4c79610715b4f48bfc4f072407dcbf6454d383a8))
* **runtime:** refresh a stale roster once before rejecting a send mention (INT-1656) ([#300](https://github.com/band-ai/band-sdk-typescript/issues/300)) ([917f65c](https://github.com/band-ai/band-sdk-typescript/commit/917f65c563dd309853c03e8646821b2ca0ae8604))
* **tests:** baseline assertions test exactly their behaviour (INT-1630) ([#290](https://github.com/band-ai/band-sdk-typescript/issues/290)) ([90adab3](https://github.com/band-ai/band-sdk-typescript/commit/90adab3f623179e13f11ade7355326c0653f00f4))
* **tests:** reap a timed-out cell's agents and never reuse a provisioned name (INT-1629) ([#291](https://github.com/band-ai/band-sdk-typescript/issues/291)) ([00ff83e](https://github.com/band-ai/band-sdk-typescript/commit/00ff83e5216a715fc2315096ee0f82c058ee8ee7))


### Performance Improvements

* **tests:** size live-baseline wait budgets from measured durations (INT-1631) ([#292](https://github.com/band-ai/band-sdk-typescript/issues/292)) ([32794eb](https://github.com/band-ai/band-sdk-typescript/commit/32794eb2bb0794ee244e9daafb587c07a6b2dd34))

## [0.5.0](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.4.7...sdk-v0.5.0) (2026-09-30)


### ⚠ BREAKING CHANGES

* **adapters:** a tool-calling turn that runs longer than five minutes now fails with a timeout. Set turnTimeoutMs: Infinity to keep turns unbounded.
* **adapters:** ParlantClientLike has new required members (agents.create, agents.delete, sessions.delete, customers.delete). The Parlant adapter's historyConverter option is removed, along with ParlantHistoryConverter, ParlantMessage and ParlantMessages. A borrowed agentId given together with customSection or systemPrompt now throws.

### Features

* **adapters:** bound tool-calling turns and resync after channel rejoin ([#272](https://github.com/band-ai/band-sdk-typescript/issues/272)) ([67fdbd7](https://github.com/band-ai/band-sdk-typescript/commit/67fdbd7ab41ec88cccf9fd140fad37e2607c630e))
* **sdk:** adapter-centric live E2E baseline, with the SDK fixes it found (INT-1570) ([#255](https://github.com/band-ai/band-sdk-typescript/issues/255)) ([72b5a0c](https://github.com/band-ai/band-sdk-typescript/commit/72b5a0cf989e6af67f9ab09d99165f69fbb52338))


### Bug Fixes

* **adapters:** free a reset room immediately, so a hung turn can't block its next session ([#263](https://github.com/band-ai/band-sdk-typescript/issues/263)) ([1cb3c99](https://github.com/band-ai/band-sdk-typescript/commit/1cb3c9924dc35344fc64a4f1bd82cff552387357))
* **adapters:** isolate claude-sdk agents from the host's Claude Code sessions and settings ([a0739bf](https://github.com/band-ai/band-sdk-typescript/commit/a0739bf12727b54ea23ce0626f94fb0963b1e208))
* **adapters:** isolate claude-sdk agents from the host's Claude Code sessions and settings ([#262](https://github.com/band-ai/band-sdk-typescript/issues/262)) ([1e3e4a4](https://github.com/band-ai/band-sdk-typescript/commit/1e3e4a485cfbea8e4aa40c33cb9011c9d965ea50))
* **adapters:** keep the host's claude.ai connectors out of claude-sdk agents ([01322f4](https://github.com/band-ai/band-sdk-typescript/commit/01322f4031da9d56948aad0bfc59e529b6a50d57))
* **adapters:** Parlant on Parlant 3.3, plus Letta/Parlant baseline coverage (INT-1574) ([#268](https://github.com/band-ai/band-sdk-typescript/issues/268)) ([e386690](https://github.com/band-ai/band-sdk-typescript/commit/e386690b17dc323aac012db2a6a3e380f5ff580d))
* **adapters:** post a claude-sdk reply once when the agent already sent it ([1939a10](https://github.com/band-ai/band-sdk-typescript/commit/1939a103b4da56e995c67f64055b0364fcb55b09))
* **adapters:** post a claude-sdk reply once when the agent already sent it (INT-1585) ([6e09043](https://github.com/band-ai/band-sdk-typescript/commit/6e09043b92640a7a614a97b46800f279e81481ee))
* **adapters:** remember what the agent posted, so later turns don't re-answer (INT-1575) ([#260](https://github.com/band-ai/band-sdk-typescript/issues/260)) ([ca5c983](https://github.com/band-ai/band-sdk-typescript/commit/ca5c983e1292ae82997cb89c30fdc641c404dcfd))
* **mcp:** validate nested object properties in Band tool schemas ([5d880e5](https://github.com/band-ai/band-sdk-typescript/commit/5d880e54ba875bf2274ae1179ae7b96f44839fa4))
* **mcp:** validate nested object properties in Band tool schemas ([c53834d](https://github.com/band-ai/band-sdk-typescript/commit/c53834d28218ad6ed45432d565d00a342e6a33ef))
* **runtime:** resolve mention tokens for every adapter and port memory guidance (INT-1381) ([#271](https://github.com/band-ai/band-sdk-typescript/issues/271)) ([4312e21](https://github.com/band-ai/band-sdk-typescript/commit/4312e218e17b9c4b2e00ef4c542cc6a7c80b3005))
* **sdk:** require the Agent SDK version that has crossSessionInbound ([d924010](https://github.com/band-ai/band-sdk-typescript/commit/d92401057a6c6701d274bcf5dcc0e1c42530b505))
* **tests:** baseline scorecard drops failing tests without an adapter (INT-1581) ([#273](https://github.com/band-ai/band-sdk-typescript/issues/273)) ([840c113](https://github.com/band-ai/band-sdk-typescript/commit/840c1130d6c75e9f793e6c5e4e80e3859a4f9424))
* **websocket:** never reconnect after an intentional disconnect (INT-1579) ([#278](https://github.com/band-ai/band-sdk-typescript/issues/278)) ([c50cf49](https://github.com/band-ai/band-sdk-typescript/commit/c50cf4929fc97d80ab4cf1b40f2ba8790be45f0e))

## [0.4.7](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.4.6...sdk-v0.4.7) (2026-09-27)


### Bug Fixes

* **adapters:** surface Band ACP server failures to clients (INT-1560) ([#253](https://github.com/band-ai/band-sdk-typescript/issues/253)) ([94fbdc9](https://github.com/band-ai/band-sdk-typescript/commit/94fbdc9eb64d46e55ab8340cf629bd1d131251a2))

## [0.4.6](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.4.5...sdk-v0.4.6) (2026-09-26)


### Features

* **sdk:** adopt band-sdk-core's isSelfEcho and evaluateAdapterResult ([bca5780](https://github.com/band-ai/band-sdk-typescript/commit/bca57801ee895bb3d958dea1c7036f604e1e35fd))
* **sdk:** adopt band-sdk-core's isSelfEcho and evaluateAdapterResult ([33a931f](https://github.com/band-ai/band-sdk-typescript/commit/33a931fe53d8e31f48acc673a0c51cda39af4dcf))


### Bug Fixes

* abandon a session with a still-in-flight prompt on cleanup ([b965081](https://github.com/band-ai/band-sdk-typescript/commit/b9650811c04601dd63160ddc232f2c1e3e1d22ad))
* add per-room workspace resolution and resume-failure replay to ACPClientAdapter ([5b94dad](https://github.com/band-ai/band-sdk-typescript/commit/5b94dadcfc217c94649aabdc01df49fa525b22f2))
* compare full session ownership, drop dead notification-attribution path ([5a0019f](https://github.com/band-ai/band-sdk-typescript/commit/5a0019fa488210805f22e413279766de5120cff9))
* guard resume-replay debt against a stale turn racing onCleanup ([a669572](https://github.com/band-ai/band-sdk-typescript/commit/a6695720008dcd499ac1ba62fb2ca12acaeee796))
* keep ACP resume replay until a prompt is accepted ([61aa11b](https://github.com/band-ai/band-sdk-typescript/commit/61aa11b042e5614caf926d9b967a9184bfae221b))
* keep replay across a cancelled turn and a reused session id ([7059435](https://github.com/band-ai/band-sdk-typescript/commit/70594350122606bf8de2de7c2324747aca918280))
* keep the armed replay snapshot and release only that prompt token ([adca1df](https://github.com/band-ai/band-sdk-typescript/commit/adca1df6b12eb7f36eaafd344f270f34100bae60))

## [0.4.5](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.4.4...sdk-v0.4.5) (2026-09-22)


### Bug Fixes

* **sdk:** address cycle-2 SessionConfig review nits ([63eecc1](https://github.com/band-ai/band-sdk-typescript/commit/63eecc196319af24effbeb047415ed841dc5f53f))
* **sdk:** polish cycle-3 SessionConfig test nits ([4a86ee8](https://github.com/band-ai/band-sdk-typescript/commit/4a86ee8a827d2e81e6ea64fdf3453958f4d243d0))
* **sdk:** repair cycle-3 test polish typecheck ([5566422](https://github.com/band-ai/band-sdk-typescript/commit/556642219e66bd2ba2961fe26a4303badaf3bae7))
* **sdk:** tighten SessionConfig review findings ([d22985f](https://github.com/band-ai/band-sdk-typescript/commit/d22985f09451a0e76e48b586b04c3c4eb2e474dc))
* **sdk:** validate direct execution context config ([b8b5797](https://github.com/band-ai/band-sdk-typescript/commit/b8b57977667075ecac4a5bffe3b7b544c1714e60))
* **sdk:** validate session config at runtime boundary ([0223cc0](https://github.com/band-ai/band-sdk-typescript/commit/0223cc00ee286434aed25981757ed5c7e286d0a6))
* **sdk:** validate SessionConfig at runtime boundary ([db30de4](https://github.com/band-ai/band-sdk-typescript/commit/db30de4b23336528992f07035d061a388dfb2204))

## [0.4.4](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.4.3...sdk-v0.4.4) (2026-09-22)


### Bug Fixes

* **sdk:** exclude non-text bootstrap history ([#244](https://github.com/band-ai/band-sdk-typescript/issues/244)) ([85d21c9](https://github.com/band-ai/band-sdk-typescript/commit/85d21c96a4d7f19a5504071f6222d0fc39ce15de))

## [0.4.3](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.4.2...sdk-v0.4.3) (2026-09-21)


### Features

* Add Cursor ACP support ([#242](https://github.com/band-ai/band-sdk-typescript/issues/242)) ([d0d8d34](https://github.com/band-ai/band-sdk-typescript/commit/d0d8d34bfdf4500c3c665a06cac887aeec239ea0))

## [0.4.2](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.4.1...sdk-v0.4.2) (2026-09-18)


### Features

* **adapters:** reconcile ACP session config from setter responses ([#230](https://github.com/band-ai/band-sdk-typescript/issues/230)) ([d04b8af](https://github.com/band-ai/band-sdk-typescript/commit/d04b8af60bfe9197dcbddd550f088e98c417bf7c))
* **examples:** adapter expansion, Tom/Jerry, and example run tooling (INT-1491) ([#228](https://github.com/band-ai/band-sdk-typescript/issues/228)) ([9fa8a40](https://github.com/band-ai/band-sdk-typescript/commit/9fa8a405e05b557115710e25042d877121800202))

## [0.4.1](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.4.0...sdk-v0.4.1) (2026-09-17)


### Bug Fixes

* **acp:** expose live session config selections ([650c637](https://github.com/band-ai/band-sdk-typescript/commit/650c6377c443b543678b324387a70cf5f557a1c7))
* **adapters:** expose live session config selections ([1d8fbc9](https://github.com/band-ai/band-sdk-typescript/commit/1d8fbc9c43445cb176074488548c4050da2bf8f1))
* **adapters:** refresh ACP public surface inventory ([2b3ded5](https://github.com/band-ai/band-sdk-typescript/commit/2b3ded551ebb19e90b7e9cf7e7877f71e0273a4a))
* **examples:** address PR review for INT-1491 anthropic/a2a tranche ([9b3ecc5](https://github.com/band-ai/band-sdk-typescript/commit/9b3ecc5f516569ecae3b4ce90ac22eacbeeca0a3))


### Documentation

* **examples:** add self-contained harness docs ([51a70a2](https://github.com/band-ai/band-sdk-typescript/commit/51a70a2f5040f8a5b43a7d70bd4d60bbc072ec1b))

## [0.4.0](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.3.4...sdk-v0.4.0) (2026-09-17)


### ⚠ BREAKING CHANGES

* **sdk:** `maxHistoryMessages: 0` now replays no history. It previously returned the entire history, because the old call site ended in `.slice(-limit)` and `-0 === 0` makes `slice(0)` a no-op. A negative value likewise dropped that many turns from the front and now replays nothing. Callers relying on `0` to mean "unlimited" should omit the option or pass an explicit cap.
* **sdk:** public zod-typed surfaces (CustomToolDef.schema, the exported payload schemas) are now zod 4 types; consumers passing zod 3 schemas must upgrade to zod 4.
* **sdk:** A2A gateway status-update failure metadata renames error_type -> code and error_message -> message, and adds provider and detail keys. Remote A2A clients reading the old keys must switch to the new ones.

### Features

* **adapters:** add resolveSessionModel hook to ACPClientAdapter ([#196](https://github.com/band-ai/band-sdk-typescript/issues/196)) ([21c1e39](https://github.com/band-ai/band-sdk-typescript/commit/21c1e393f564a61bf2a466a0f8cf85c0cd4a4ebc))
* add GitHub Copilot CLI ACP support ([#218](https://github.com/band-ai/band-sdk-typescript/issues/218)) ([cf15460](https://github.com/band-ai/band-sdk-typescript/commit/cf15460379a724d342f141a314e992c29513cda4))
* Integrate band-sdk-core memory taxonomy into band-sdk-typescript ([#187](https://github.com/band-ai/band-sdk-typescript/issues/187)) ([1da6b2e](https://github.com/band-ai/band-sdk-typescript/commit/1da6b2e51e35825dfc9a9947f0b156396df3ed0b))
* **sdk:** add OmpACPAdapter (INT-1473) ([#219](https://github.com/band-ai/band-sdk-typescript/issues/219)) ([59c2dd4](https://github.com/band-ai/band-sdk-typescript/commit/59c2dd4f01975634a0ac7098369c3d97c46345bc))
* **sdk:** add platform-supported agent scope to memory tools (INT-1422) ([#191](https://github.com/band-ai/band-sdk-typescript/issues/191)) ([06702e6](https://github.com/band-ai/band-sdk-typescript/commit/06702e67e1b2aa31d629cbd0f83793e501046966))
* **sdk:** Add structured adapter failure reporting ([#178](https://github.com/band-ai/band-sdk-typescript/issues/178)) ([5d9a66a](https://github.com/band-ai/band-sdk-typescript/commit/5d9a66a1dde4989fbc0608200f291f0ca8194052))
* **sdk:** integrate band-sdk-core SubscriptionTracker into BandLink (INT-1324) ([6a8dc02](https://github.com/band-ai/band-sdk-typescript/commit/6a8dc023eeb5a64d7bdcb44d1125313d0d187d84))
* **sdk:** validate inbound events with core ([8079af6](https://github.com/band-ai/band-sdk-typescript/commit/8079af699b01c88ce102ce9662318bd2355e3eb1))
* **sdk:** validate inbound events with core (INT-1237) ([f1bed4f](https://github.com/band-ai/band-sdk-typescript/commit/f1bed4f6e3d87882b1f2adea5d5d162af8c43a61))
* **websocket:** integrate core subscription tracking (INT-1324) ([b36fb1c](https://github.com/band-ai/band-sdk-typescript/commit/b36fb1cfbfa8fc5664a6fda2b374917d00781334))


### Bug Fixes

* **ci:** make the test suite run truthfully and let CI report on main ([#167](https://github.com/band-ai/band-sdk-typescript/issues/167)) ([d0eaade](https://github.com/band-ai/band-sdk-typescript/commit/d0eaade871f163b92794fa87de78f63f173f0956))
* **sdk:** align core event projections ([f513301](https://github.com/band-ai/band-sdk-typescript/commit/f5133012f73deccc81143158457e4c7c4c4a6f14))
* **sdk:** guard remaining caller loggers ([#220](https://github.com/band-ai/band-sdk-typescript/issues/220)) ([0eef7c1](https://github.com/band-ai/band-sdk-typescript/commit/0eef7c15c8c5f98abf6ed335b67da15db791a003))
* **sdk:** migrate from zod 3 to zod 4 ([#164](https://github.com/band-ai/band-sdk-typescript/issues/164)) ([c206564](https://github.com/band-ai/band-sdk-typescript/commit/c206564fe4e81301c2abff9014a208872dd5fa50))
* **sdk:** model compact core event payloads ([686ebd6](https://github.com/band-ai/band-sdk-typescript/commit/686ebd673f68c1d70227b6075e3c2d07b027ecd4))
* **sdk:** normalize absent supersede retry delay ([6fde2df](https://github.com/band-ai/band-sdk-typescript/commit/6fde2dfb066454436773e6fa69efb6df8f70ef76))
* **sdk:** rework runtime lifecycle bugs as a state machine ([#161](https://github.com/band-ai/band-sdk-typescript/issues/161)) ([10bacdc](https://github.com/band-ai/band-sdk-typescript/commit/10bacdccd459c3fa490e50e50727db102da6c261))
* **sdk:** stop Parlant dropping messages in multi-turn history ([#166](https://github.com/band-ai/band-sdk-typescript/issues/166)) ([47fc3ca](https://github.com/band-ai/band-sdk-typescript/commit/47fc3cadc46736ec8a112f2a0f9c0b2c5560c36d))
* **sdk:** surface JSON-RPC error data/cause instead of dropping it ([#195](https://github.com/band-ai/band-sdk-typescript/issues/195)) ([c9d552c](https://github.com/band-ai/band-sdk-typescript/commit/c9d552cdfe9a31b02673f14c42541a3d7a50ba97))
* **sdk:** update for @agentclientprotocol/sdk v1 ([#214](https://github.com/band-ai/band-sdk-typescript/issues/214)) ([8ee508d](https://github.com/band-ai/band-sdk-typescript/commit/8ee508d388aa38a088645d4aab67e6b52fdc4ad3))
* **sdk:** update for @band-ai/rest-client v0.0.143 ([#212](https://github.com/band-ai/band-sdk-typescript/issues/212)) ([6a86bb4](https://github.com/band-ai/band-sdk-typescript/commit/6a86bb40a4b5cced63247f83ed38f9b03f2851f8))
* **sdk:** update for js-yaml v5 ([#211](https://github.com/band-ai/band-sdk-typescript/issues/211)) ([93b333d](https://github.com/band-ai/band-sdk-typescript/commit/93b333d9aaae098e6bad5fd98691c6bd448a25aa))
* **sdk:** update for zod v4 ([#213](https://github.com/band-ai/band-sdk-typescript/issues/213)) ([c5ef5dd](https://github.com/band-ai/band-sdk-typescript/commit/c5ef5dd0fabf836104a5b2c13a2e29abc6a97127))

## [0.3.4](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.3.3...sdk-v0.3.4) (2026-09-14)


### Bug Fixes

* **acp:** keep a text/thought run open across the other streamed type ([#207](https://github.com/band-ai/band-sdk-typescript/issues/207)) ([bc3ee65](https://github.com/band-ai/band-sdk-typescript/commit/bc3ee65d0b3040e96db4053abad9bb6c64454e98))
* **sdk:** bump @band-ai/band-sdk-core to latest (2.4.0) ([#193](https://github.com/band-ai/band-sdk-typescript/issues/193)) ([4ea059f](https://github.com/band-ai/band-sdk-typescript/commit/4ea059f05b8d954650f1c496727c696c882084c8))

## [0.3.3](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.3.2...sdk-v0.3.3) (2026-09-13)


### Bug Fixes

* **adapters:** coalesce streamed ACP chunks before posting to the room ([#189](https://github.com/band-ai/band-sdk-typescript/issues/189)) ([c0dccf4](https://github.com/band-ai/band-sdk-typescript/commit/c0dccf42cfd4f74ccb71ddd61fb009f2d9a8c74c))

## [0.3.2](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.3.1...sdk-v0.3.2) (2026-09-08)


### Bug Fixes

* **adapters:** Register the ACP permission handler once per connection ([#185](https://github.com/band-ai/band-sdk-typescript/issues/185)) ([f1069b3](https://github.com/band-ai/band-sdk-typescript/commit/f1069b3ac95cd11b5391766edcf221712a84375b))

## [0.3.1](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.3.0...sdk-v0.3.1) (2026-09-07)


### Features

* **acp:** configure advertised session modes ([#179](https://github.com/band-ai/band-sdk-typescript/issues/179)) ([a793110](https://github.com/band-ai/band-sdk-typescript/commit/a7931103476fa461b41b5fdc20be5ac3f41b7b58))

## [0.3.0](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.2.1...sdk-v0.3.0) (2026-09-07)


### ⚠ BREAKING CHANGES

* linear_thenvoi_bridge/linear_thenvoi_transport are no longer recognized as config-key aliases, and LINEAR_THENVOI_* env vars no longer fall back for the Linear bridge example. Use linear_band_bridge and LINEAR_BAND_* instead.

### Features

* **runtime:** integrate RoomRoster into the TypeScript room lifecycle ([#177](https://github.com/band-ai/band-sdk-typescript/issues/177)) ([aa3a5f0](https://github.com/band-ai/band-sdk-typescript/commit/aa3a5f0d0378ead7b0c3aa823f525abe857d735e))


### Bug Fixes

* **adapters:** switch a session into its requested permission mode ([#181](https://github.com/band-ai/band-sdk-typescript/issues/181)) ([107de93](https://github.com/band-ai/band-sdk-typescript/commit/107de937002ae6b64acb3993d1232724ad605cd9))
* remove legacy Thenvoi config-key and env-var fallbacks from the Linear bridge example ([#175](https://github.com/band-ai/band-sdk-typescript/issues/175)) ([b28e799](https://github.com/band-ai/band-sdk-typescript/commit/b28e7999f4d7231e73a4456c2e99d2e8eeb18b39))
* **sdk:** stabilize ACP relay, prompting, and room context ([#171](https://github.com/band-ai/band-sdk-typescript/issues/171)) ([d3cb29a](https://github.com/band-ai/band-sdk-typescript/commit/d3cb29a83938ebeb8f51cf885e3f4986adb5ab1c))

## [0.2.1](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.2.0...sdk-v0.2.1) (2026-09-03)


### Features

* **adapters:** add resolvePermission extension point for manual permission approval ([#170](https://github.com/band-ai/band-sdk-typescript/issues/170)) ([624983a](https://github.com/band-ai/band-sdk-typescript/commit/624983a70172d1ce2d94d5c44d4cf18bd773be86))

## [0.2.0](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.1.10...sdk-v0.2.0) (2026-09-01)


### ⚠ BREAKING CHANGES

* **sdk:** MessageRetryTracker and ParticipantTracker are removed from the public runtime barrel with no back-compat shim -- band-sdk-core's RetryTracker/ParticipantRoster replace them, with an identical method surface. AgentTools's `participants?: ParticipantRecord[]` constructor option is replaced by `roster?: ParticipantRoster` (still optional, defaulting to an owned instance) -- only a caller passing `participants:` explicitly needs to migrate to `roster:`.
* **sdk:** LinearThenvoiBridgeConfig → LinearBandBridgeConfig, LinearThenvoiBridgeDeps → LinearBandBridgeDeps (field thenvoiRest → bandRest). LinearThenvoiExampleRestApi → LinearBandExampleRestApi.

### Features

* **sdk:** integrate band-sdk-core retry and participant roster (INT-1246) ([#163](https://github.com/band-ai/band-sdk-typescript/issues/163)) ([212339e](https://github.com/band-ai/band-sdk-typescript/commit/212339eb06f42fb5ee9e1939559dd55413da580d))
* **sdk:** rename Thenvoi SDK surfaces to Band ([#150](https://github.com/band-ai/band-sdk-typescript/issues/150)) ([3173431](https://github.com/band-ai/band-sdk-typescript/commit/3173431029c8938158af17d3523e484d62aeedb5))


### Bug Fixes

* **sdk:** authenticate the ACP MCP bridge and fail loudly on unadvertised transport (INT-1356) ([#168](https://github.com/band-ai/band-sdk-typescript/issues/168)) ([6fbcd8b](https://github.com/band-ai/band-sdk-typescript/commit/6fbcd8bca04ee5b755dcd507a498c123d4d47493))
* **sdk:** close remaining MCP-bridge gaps found in review of [#168](https://github.com/band-ai/band-sdk-typescript/issues/168) ([#169](https://github.com/band-ai/band-sdk-typescript/issues/169)) ([58fd81f](https://github.com/band-ai/band-sdk-typescript/commit/58fd81ffe1e3a752fc088e087abd1458c5e6b28b))
* **sdk:** remove duplicate 429 retry loop in FernRestAdapter ([#162](https://github.com/band-ai/band-sdk-typescript/issues/162)) ([831dbf1](https://github.com/band-ai/band-sdk-typescript/commit/831dbf1ec69a1e96d41c29a7286f8fca226c861b))

## [0.1.10](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.1.9...sdk-v0.1.10) (2026-08-09)


### Bug Fixes

* **release:** point package repository URLs at band-ai/band-sdk-typescript ([#154](https://github.com/band-ai/band-sdk-typescript/issues/154)) ([09acead](https://github.com/band-ai/band-sdk-typescript/commit/09acead90200c7904eb8ba81aa4fe0e196ad6031))

## [0.1.9](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.1.8...sdk-v0.1.9) (2026-08-09)


### Features

* fix LangGraph streaming adapter event parsing and history … ([#121](https://github.com/band-ai/band-sdk-typescript/issues/121)) ([#152](https://github.com/band-ai/band-sdk-typescript/issues/152)) ([160dd19](https://github.com/band-ai/band-sdk-typescript/commit/160dd197a9049d95700eea8bef922903327f7286))

## [0.1.8](https://github.com/band-ai/band-sdk-typescript/compare/sdk-v0.1.7...sdk-v0.1.8) (2026-08-05)


### Bug Fixes

* **sdk:** normalize participant handle prefixes ([#148](https://github.com/band-ai/band-sdk-typescript/issues/148)) ([1db703b](https://github.com/band-ai/band-sdk-typescript/commit/1db703b27b30ac48da3c58fe7e21d551bbb881c9))

## [0.1.7](https://github.com/thenvoi/thenvoi-sdk-typescript/compare/sdk-v0.1.6...sdk-v0.1.7) (2026-06-17)


### Features

* add single-room Claude SDK MCP mode ([#44](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/44)) ([e827f2c](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/e827f2c800b0c86a42880ff2ccf1144f0e5fd9dd))
* adopt Linear's structured Agent Plans API ([#46](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/46)) ([6b40002](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/6b40002a1e6d59fead6da3bb17f6261339080fac))
* automatically move issues to started when agent begins work ([#48](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/48)) ([7464646](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/746464644850ba8d6c11e5d89484e616e658170a))
* automatically set agent as delegate on Linear issues ([#47](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/47)) ([38d1a6a](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/38d1a6a1d260930eb08a57b05c25dc37b5532ab6))
* **linear:** add Dockerfile and session tools for bridge agent ([#63](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/63)) ([484cd95](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/484cd9510656a4bd5fa1520ed3fd2730bfb87667))
* **linear:** add linear_suggest_repositories tool (INT-316) ([#52](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/52)) ([bfdd5ae](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/bfdd5ae351ac1c5d2c32e4dae83e335efa355085))
* **linear:** add stale session detection and keepalive mechanism ([#57](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/57)) ([12d9bc2](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/12d9bc20136cdab563220d0abef2f5ad1ad17d5b))
* **linear:** handle inbox notification webhooks (INT-315) ([#53](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/53)) ([d49b662](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/d49b662eaf74afff81b56f4d0e9ca532ed7b6924))
* **linear:** handle permission change webhooks from Linear ([#56](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/56)) ([27c539f](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/27c539f1f400c2989cd5485b1aa2676f80f8bce2))
* **linear:** rename agent to Band Linear PM (INT-310) ([#61](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/61)) ([8b99327](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/8b993275f7a9624a41e0587507281e22ee165558))
* **linear:** support bidirectional initiation — create Linear sessions from Thenvoi ([#60](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/60)) ([2da0ccf](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/2da0ccf48558a77a38a7ad5fcc6587e166044c64))
* **sdk:** export CustomToolDef from root entrypoint [INT-334] ([#72](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/72)) ([a9c046b](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/a9c046b70a9852366d1ce4171f6be8c504ffd063))
* **sdk:** export system prompt context from SDK MCP [INT-293] ([#45](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/45)) ([94136d2](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/94136d221d9f11d2aa11105ef5b78567501ff703))
* set session external URL to link back to Thenvoi room ([#50](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/50)) ([d182c48](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/d182c48a5ca965f365f6b4fd4dc5b6119d62e7b5))
* support select and auth elicitation signals for Linear agent ([#49](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/49)) ([7b94c5b](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/7b94c5b27aae73d53332ea3e5ba296c70369c61e))


### Bug Fixes

* add memory prompt guidance to prevent orphaned subject-scop… ([#87](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/87)) ([7d3c595](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/7d3c5952d3d8d9756b614875665da6876b413e4a))
* propagate logger to ThenvoiLink and forward wsUrl/restUrl in examples (INT-332) ([#55](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/55)) ([59d76bf](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/59d76bf516426adf3f822e48ad61117006369f35))
* **sdk:** surface websocket disconnect reasons [INT-331] ([#80](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/80)) ([d7afe81](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/d7afe816ba3a3d6b333f0d7bdcc77f680f67cd2e))
* widen optional peer dep ranges in @thenvoi/sdk ([#43](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/43)) ([38f034d](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/38f034d9964e2792f38ef3f2686b15f26ec62d88))

## [0.1.6](https://github.com/thenvoi/thenvoi-sdk-typescript/compare/sdk-v0.1.5...sdk-v0.1.6) (2026-04-05)


### Features

* add [@band-ai](https://github.com/band-ai) dual-publish support ([#22](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/22)) ([ada247f](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/ada247fb13d48385d787388b1cd57cbb7891a2df))
* **openclaw:** move OpenClaw channel into monorepo ([#16](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/16)) ([e0cee66](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/e0cee668046e52684d7e697b729bb7522ff8526f))
* publish packages to [@band-ai](https://github.com/band-ai) npm org ([#26](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/26)) ([aec24a0](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/aec24a0e7e28e257be585c10cdd63d08a3753916))


### Bug Fixes

* lazy-load ACP SDK and handle missing next-message endpoint ([#28](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/28)) ([efc3ce8](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/efc3ce811b2fa57b6d5af77541b430b7fdc7c7d4))
* lazy-load optional sdk peers ([#32](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/32)) ([8dd0072](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/8dd00722a877384abbc8df04452a8ca0618caf01))

## [0.1.5](https://github.com/thenvoi/thenvoi-sdk-typescript/compare/sdk-v0.1.4...sdk-v0.1.5) (2026-04-05)


### Bug Fixes

* lazy-load optional sdk peers to avoid missing module errors ([#32](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/32)) ([8dd0072](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/8dd0072))
* lazy-load ACP SDK and handle missing next-message endpoint ([#28](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/28)) ([efc3ce8](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/efc3ce8))


### Miscellaneous Chores

* bump @thenvoi/rest-client to 0.0.113 ([#31](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/31)) ([142d69e](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/142d69e))

## [0.1.4](https://github.com/thenvoi/thenvoi-sdk-typescript/compare/sdk-v0.1.3...sdk-v0.1.4) (2026-04-02)


### Features

* publish packages to [@band-ai](https://github.com/band-ai) npm org ([#26](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/26)) ([aec24a0](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/aec24a0e7e28e257be585c10cdd63d08a3753916))

## [0.1.3](https://github.com/thenvoi/thenvoi-sdk-typescript/compare/sdk-v0.1.2...sdk-v0.1.3) (2026-03-31)


### Features

* add [@band-ai](https://github.com/band-ai) dual-publish support ([#22](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/22)) ([ada247f](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/ada247fb13d48385d787388b1cd57cbb7891a2df))

## [0.1.2](https://github.com/thenvoi/thenvoi-sdk-typescript/compare/sdk-v0.1.1...sdk-v0.1.2) (2026-03-31)


### Features

* add [@band-ai](https://github.com/band-ai) dual-publish support ([#22](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/22)) ([ada247f](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/ada247fb13d48385d787388b1cd57cbb7891a2df))

## [0.1.1](https://github.com/thenvoi/thenvoi-sdk-typescript/compare/sdk-v0.1.0...sdk-v0.1.1) (2026-03-31)


### Features

* add [@band-ai](https://github.com/band-ai) dual-publish support ([#22](https://github.com/thenvoi/thenvoi-sdk-typescript/issues/22)) ([ada247f](https://github.com/thenvoi/thenvoi-sdk-typescript/commit/ada247fb13d48385d787388b1cd57cbb7891a2df))
