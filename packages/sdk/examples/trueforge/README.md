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
| `demo.ts`, `sample/` | The two-agent demo, with the file to fix and the CI that tests it |
| `chart/`, `values-band.yaml`, `Dockerfile` | The Kubernetes deployment |

## What you need

- Node 22.14 or later, and pnpm.
- Hosted TrueForge 0.191 (`STANDALONE=false`) with shared PostgreSQL and Redis, and a model configured in it.
- Two agents created in Band, each with its id and API key. Put `reviewer` in the reviewer's name: the implementer finds it by that.
- Your own Band API key, for the demo. It plays the requester.

Keep these TrueForge sessions for Band. The adapter refuses to start a turn while one that it did not start is running, and cancelling always acts on a session's latest turn.

## Try it on your machine

Run everything from `packages/sdk/`, after `pnpm install` at the repository root.

1. **Say which Band agents to run**, in `agent_config.yaml`:

   ```yaml
   trueforge_implementer:
     agent_id: "<implementer agent id>"
     api_key: "<implementer api key>"
   trueforge_reviewer:
     agent_id: "<reviewer agent id>"
     api_key: "<reviewer api key>"
   ```

2. **Fill in the settings.** Every command below reads this file, and its comments explain each setting. Git ignores both files.

   ```bash
   cp examples/trueforge/.env.example examples/trueforge/.env
   ```

3. **Save the two agents in TrueForge.** Run it again after changing a setting or an instruction:

   ```bash
   pnpm exec tsx --env-file=examples/trueforge/.env examples/trueforge/setup.ts
   ```

4. **Start the agents**, and leave them running. Each prints `connected to Band`:

   ```bash
   pnpm exec tsx --env-file=examples/trueforge/.env examples/trueforge/agents.ts
   ```

5. **Run the demo** in a second terminal. It takes about two minutes:

   ```bash
   pnpm exec tsx --env-file=examples/trueforge/.env examples/trueforge/demo.ts
   ```

The demo plays the person who reports a bug, and that person's CI. It creates a room holding only the implementer, shows what is said there, and prints one `ok` line per check:

1. The implementer gets a bug report and writes the fix. The demo tests the code it sends and sends failures back.
2. Asked for a review, it invites the reviewer. The code passes its tests but breaks a team rule only the reviewer knows, so it gets `CHANGES REQUESTED`, and the implementer reworks it.
3. The new revision goes to review with the old revision's results, so it is `BLOCKED`.
4. With its own results it gets the only `APPROVED`.

The code is the agent's own, so it differs from run to run. The demo tests it in a separate process that has no access to your files or environment. Now and then the first fix already keeps the reviewer's rule. The review then approves it at once, and the demo stops at that check.

It ends with the approved file and `Every check passed.` The verdict is advice. Merging and releasing stay with your own systems. The room stays in Band for you to read.

**To use it on your own code**, talk to the implementer in a Band room as the demo does: paste a file, say what is wrong, and post your test results with a revision id. For real work, give both agents access to your repository through TrueForge, post results from your CI, and put your team's rules in `instructions/reviewer.md`.

**To see an approval**, set `APPROVE_INVITES=true` in `.env`, run steps 3 and 5 again, and approve the invitation in TrueForge when the demo shows `[TrueForge] Paused`. It waits up to 15 minutes.

## Deploy to EKS

You also need Helm, a namespace shared with TrueForge, encrypted pod traffic, an enforced NetworkPolicy (on the VPC CNI, turn on its network policy support), and a storage class backed by a volume with file locks, such as EBS.

**TrueForge login.** The agents send the token of the user who will own the sessions. Only that user can approve or answer a paused turn. Login tokens expire, so have your identity tooling keep the `trueforge-login` Secret below current for the same user. The agents read it again on every request. Where TrueForge runs without login, skip that Secret and set `trueforge.tokenSecretName: ""` in `values-band.yaml`.

**Band platform.** The deployed agents use `app.band.ai`. For another platform, add `ws_url` and `rest_url` to both sections of `agent_config.yaml`.

**Outbound policy.** If TrueForge restricts outbound URLs, allow the Band Service in its own values:

```yaml
networkPolicy:
  enabled: true
  outbound:
    allowedHosts: ["band-trueforge"]
```

**Saved agents.** In `.env`, remove `BAND_MCP_URL` and `BAND_MCP_HOST`, point `TRUEFORGE_BASE_URL` at this TrueForge (a port-forward works), and set `TRUEFORGE_TOKEN` to an administrator's token. Then run `setup.ts` as in step 3 above. The agents must be visible to the sessions' owner. TrueForge can only list a connector's tools during a turn, so its connector page shows an error for these two.

**Image.** Build and push it from the repository root:

```bash
docker build --platform linux/amd64 -f packages/sdk/examples/trueforge/Dockerfile -t "$IMAGE" . && docker push "$IMAGE"
```

**Secrets.** Do the rest from `packages/sdk/examples/trueforge/`. Set `NS` to TrueForge's namespace, fill in `values-band.yaml`, and create the Secrets:

```bash
set -a; . ./.env; set +a
kubectl -n "$NS" create secret generic band-agents --from-file=agent_config.yaml=../../agent_config.yaml
kubectl -n "$NS" create secret generic band-connectors --from-literal=implementer="$IMPLEMENTER_MCP_TOKEN" --from-literal=reviewer="$REVIEWER_MCP_TOKEN"
kubectl -n "$NS" create secret generic trueforge-login --from-file=token=/path/to/token
```

**Install.** Check first, and install once that passes:

```bash
helm template band-trueforge ./chart -n "$NS" -f values-band.yaml | kubectl -n "$NS" apply --dry-run=server -f -
```

```bash
helm upgrade --install band-trueforge ./chart -n "$NS" -f values-band.yaml --wait
kubectl -n "$NS" rollout status deployment/band-trueforge --timeout=120s
kubectl -n "$NS" get service,networkpolicy band-trueforge
kubectl -n "$NS" get pods -l app=band-trueforge
```

Band runs one replica and is replaced, never doubled, on an upgrade: each agent has one connection owner. TrueForge keeps its own replicas and rollout settings. Restart Band after changing `band-agents` with `kubectl -n "$NS" rollout restart deployment/band-trueforge`. To change a connector secret, update `band-connectors`, run `setup.ts` again with the new values so TrueForge sends them, then restart Band. A renewed `trueforge-login` needs no restart.

**Rehearse on minikube.** The same steps work there. Start it with `minikube start --cni=calico`, which enforces NetworkPolicy. Load the image with `minikube image load "$IMAGE"` instead of pushing it, and set `storageClassName: standard` in `values-band.yaml`.

## Verify

1. **Ports.** Both answer from every TrueForge server, and from no other pod:

   ```bash
   PROBE='for (const port of [8788, 8789]) await fetch(`http://band-trueforge:${port}/healthz`, { signal: AbortSignal.timeout(3000) }).then((r) => console.log(port, r.status), () => console.log(port, "refused"))'
   for POD in $(kubectl -n "$NS" get pods -l app.kubernetes.io/name=trueforge -o name); do kubectl -n "$NS" exec "$POD" -- node --input-type=module -e "$PROBE"; done
   kubectl -n "$NS" run unrelated --rm -i --restart=Never --image=node:22-slim -- node --input-type=module -e "$PROBE"
   ```

   The last command must print `refused` twice. If it prints `200`, the cluster does not enforce NetworkPolicy.

2. **Handoff.** Run the demo from `packages/sdk/`, as in step 5 of [Try it on your machine](#try-it-on-your-machine).

3. **Approval on another replica.** Set `APPROVE_INVITES=true`, run `setup.ts` again and repeat the demo. When it shows `[TrueForge] Paused`, find the server running it in the TrueForge logs, forward a port to a different one with `kubectl -n "$NS" port-forward pod/<other-trueforge-pod> 8790`, and approve there as the sessions' owner.

4. **Restarts.** While an agent works, run `kubectl -n "$NS" rollout restart deployment/band-trueforge`. The new pod picks the same turn up and the room gets one reply. Scale TrueForge up and down and repeat the demo.

## When something goes wrong

If the demo keeps waiting, look at the terminal running `agents.ts`: a failed turn is printed there. On your machine, `LOG_LEVEL=debug` in `.env` shows everything the agents do.

| The room or log says | Meaning |
|---|---|
| `Set TRUEFORGE_MODEL`, or another name | That setting is missing from `.env`. |
| `connect ECONNREFUSED` or `fetch failed` in the room | TrueForge cannot reach the agents. Check `BAND_MCP_URL` and `BAND_MCP_HOST`, then run `setup.ts` again and restart `agents.ts`. |
| `Status code: 401` | The sessions' owner's login token expired. Update the `trueforge-login` Secret, or the file `TRUEFORGE_TOKEN_FILE` names. The agents pick it up within about two minutes, without a restart. Then send the message again. |
| The implementer finds no reviewer | The reviewer's name lacks `reviewer`, or the implementer may not invite it. |
| `Paused, waiting for ...` | The sessions' owner must answer in TrueForge within 30 minutes, or the turn is cancelled. Band never approves. |
| `stopped making progress` | No new event for 150 seconds, such as when the server running the turn died. The turn was cancelled. Its tools may still have taken effect. |
| `could not be confirmed` | The cancellation was not confirmed. The turn may still run, but Band's tools refuse it. The next message ends it first. |
| `was not run again` | The turn failed while Band was away and may have acted. Read it in TrueForge, then send a new message. |
| `mcp_server.request_refused` in the log | A tool call came from a turn Band is not waiting on, or its connector is not the one `setup.ts` registered. |

A paused turn that resumes after both its server and Band were replaced can no longer use Band's tools: TrueForge does not store the header that identifies it. Its closing text still reaches the room.

## Roll back

Stop sending work, and let running turns end or cancel them in TrueForge. Then go back to an earlier release with `helm rollback band-trueforge -n "$NS"`, or remove it with `helm uninstall band-trueforge -n "$NS"` and disable the two connectors. The journal volume and the sessions stay, so a later install continues where this one stopped. TrueForge itself needs no change.
