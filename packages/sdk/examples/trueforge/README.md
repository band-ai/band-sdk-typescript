# TrueForge agents in Band

Runs two agents saved in [TrueForge](https://trueforge.dev), an implementer and a reviewer, as members of Band rooms through `TrueForgeAdapter`. TrueForge owns their execution, memory and approvals. Band carries the conversation: mentions, invitations and replies.

```text
Band  <── WebSocket + REST ──  band-trueforge (one pod)  ── API ──>  TrueForge servers (any number)
                                        ^                                     |
                                        └────── MCP, ports 8788 and 8789 ─────┘
```

| Path | Purpose |
|------|---------|
| `agents.ts` | The Band process: both agents, each with its own MCP port and secret |
| `setup.ts` | Registers the connectors and saves the two agents in TrueForge |
| `instructions/` | What each saved agent is told |
| `demo.ts`, `sample/` | The two-agent handoff, with a sample change in two revisions |
| `chart/`, `values-band.yaml`, `Dockerfile` | The Kubernetes deployment |

## What you need

- Hosted TrueForge 0.191 (`STANDALONE=false`) with shared PostgreSQL and Redis, and a model configured in it.
- Two Band agents, one with `reviewer` in its name. The reviewer must be someone the implementer may invite.
- For the demo, a Band user API key.
- On EKS: Helm, a namespace shared with TrueForge, encrypted pod traffic, an enforced NetworkPolicy (on the VPC CNI, turn on its network policy support), and a storage class backed by a volume with file locks, such as EBS.

Keep these TrueForge sessions for Band. The adapter refuses to start a turn while one that it did not start is running, and cancelling always acts on a session's latest turn.

## Set up

All commands run from `packages/sdk/`, and need `TRUEFORGE_BASE_URL`.

1. **Band credentials.** Write `agent_config.yaml`:

   ```yaml
   trueforge_implementer:
     agent_id: "<implementer agent id>"
     api_key: "<implementer api key>"
   trueforge_reviewer:
     agent_id: "<reviewer agent id>"
     api_key: "<reviewer api key>"
   ```

2. **Connector secrets.** Choose one random secret per agent and export them as `IMPLEMENTER_MCP_TOKEN` and `REVIEWER_MCP_TOKEN`. `openssl rand -hex 32` makes one.

3. **TrueForge login.** The adapter sends the token of the user who will own the sessions. Only that user can approve or answer a paused turn. Login tokens expire, so keep the current one in a file, which is read again on every request, and have your identity tooling renew it for the same user. Skip this only where TrueForge runs without login.

4. **Outbound policy.** If TrueForge restricts outbound URLs, allow the Band Service in its own values:

   ```yaml
   networkPolicy:
     enabled: true
     outbound:
       allowedHosts: ["band-trueforge"]
   ```

5. **Connectors and saved agents.** Run once as a TrueForge administrator, and again after changing an instruction. The agents must be visible to the user from step 3:

   ```bash
   TRUEFORGE_TOKEN=... TRUEFORGE_MODEL=provider/model pnpm exec tsx examples/trueforge/setup.ts
   ```

   The connectors point at `http://band-trueforge:8788/mcp` and `:8789/mcp`. Set `BAND_MCP_URL` for another host. TrueForge can only list a connector's tools during a turn, so its connector page shows an error for these two.

   Band's tools run without approval. Set `APPROVE_INVITES=true` to have the owner approve every invitation.

## Run locally

```bash
TRUEFORGE_TOKEN_FILE=/path/to/token pnpm exec tsx examples/trueforge/agents.ts
```

TrueForge must be able to reach this process. If it runs in a container, set `BAND_MCP_HOST=0.0.0.0` and run `setup.ts` with `BAND_MCP_URL=http://host.docker.internal`.

## Deploy to EKS

Build and push the image from the repository root:

```bash
docker build --platform linux/amd64 -f packages/sdk/examples/trueforge/Dockerfile -t "$IMAGE" . && docker push "$IMAGE"
```

From `packages/sdk/examples/trueforge/`, set `NS` to TrueForge's namespace, fill in `values-band.yaml`, and create the Secrets:

```bash
kubectl -n "$NS" create secret generic band-agents --from-file=agent_config.yaml=../../agent_config.yaml
kubectl -n "$NS" create secret generic band-connectors --from-literal=implementer="$IMPLEMENTER_MCP_TOKEN" --from-literal=reviewer="$REVIEWER_MCP_TOKEN"
kubectl -n "$NS" create secret generic trueforge-login --from-file=token=/path/to/token
```

Then check and install:

```bash
set -e
helm template band-trueforge ./chart -n "$NS" -f values-band.yaml > band.yaml
kubectl -n "$NS" apply --dry-run=server -f band.yaml
helm upgrade --install band-trueforge ./chart -n "$NS" -f values-band.yaml --wait
kubectl -n "$NS" rollout status deployment/band-trueforge --timeout=120s
kubectl -n "$NS" get service,networkpolicy band-trueforge
kubectl -n "$NS" get pods -l app=band-trueforge
```

Band runs one replica and is replaced, never doubled, on an upgrade: each agent has one connection owner. TrueForge keeps its own replicas and rollout settings. Restart Band after changing `band-agents` with `kubectl -n "$NS" rollout restart deployment/band-trueforge`. To change a connector secret, update `band-connectors`, run `setup.ts` again with the new values so TrueForge sends them, then restart Band. A renewed `trueforge-login` needs no restart.

## Verify

1. **Ports.** Both answer from every TrueForge server, and from no other pod:

   ```bash
   PROBE='for (const port of [8788, 8789]) await fetch(`http://band-trueforge:${port}/healthz`, { signal: AbortSignal.timeout(3000) }).then((r) => console.log(port, r.status), () => console.log(port, "refused"))'
   for POD in $(kubectl -n "$NS" get pods -l app.kubernetes.io/name=trueforge -o name); do kubectl -n "$NS" exec "$POD" -- node --input-type=module -e "$PROBE"; done
   kubectl -n "$NS" run unrelated --rm -i --restart=Never --image=node:22-slim -- node --input-type=module -e "$PROBE"
   ```

   The last command must print `refused` twice. If it prints `200`, the cluster does not enforce NetworkPolicy.

2. **Handoff.** Run the demo from `packages/sdk/`:

   ```bash
   BAND_API_KEY_USER=... pnpm exec tsx examples/trueforge/demo.ts
   ```

   It creates a room holding only the implementer and prints one `ok` line per check: the implementer invites the reviewer; revision A, whose tests fail, gets changes requested; revision B with A's results is blocked; B with its own results gets the only approval. The verdict is advice. Merging and releasing stay with your own systems.

3. **Approval on another replica.** Run `setup.ts` again with `APPROVE_INVITES=true` and repeat the demo. The room is told what the turn waits for. Find the server running it in the TrueForge logs, forward a port to a different one with `kubectl -n "$NS" port-forward pod/<other-trueforge-pod> 8790`, and approve there as the sessions' owner. The demo waits up to 15 minutes for each step.

4. **Restarts.** While an agent works, run `kubectl -n "$NS" rollout restart deployment/band-trueforge`. The new pod picks the same turn up and the room gets one reply. Scale TrueForge up and down and repeat the demo.

## When something goes wrong

| The room or log says | Meaning |
|---|---|
| `Paused, waiting for ...` | The sessions' owner must answer in TrueForge within 30 minutes, or the turn is cancelled. Band never approves. |
| `stopped making progress` | No new event for 150 seconds, such as when the server running the turn died. The turn was cancelled. Its tools may still have taken effect. |
| `could not be confirmed` | The cancellation was not confirmed. The turn may still run, but Band's tools refuse it. The next message ends it first. |
| `was not run again` | The turn failed while Band was away and may have acted. Read it in TrueForge, then send a new message. |
| `mcp_server.request_refused` in the log | A tool call came from a turn Band is not waiting on, or the connector's name differs from `mcp.connector`. |

A paused turn that resumes after both its server and Band were replaced can no longer use Band's tools: TrueForge does not store the header that identifies it. Its closing text still reaches the room.

## Roll back

Stop sending work, and let running turns end or cancel them in TrueForge. Then go back to an earlier release with `helm rollback band-trueforge -n "$NS"`, or remove it with `helm uninstall band-trueforge -n "$NS"` and disable the two connectors. The journal volume and the sessions stay, so a later install continues where this one stopped. TrueForge itself needs no change.
