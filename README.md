# orbit-cli

Universal command-line interface for [Orbit](https://github.com/kenmazaika/orbit) — a private,
object-backed workspace for documents, artifacts, inbox decisions, and agent collaboration.

It talks only to the Orbit HTTP API (`/api/v1`). It has no database driver, no vault dependency, and no
built-in agent runtime: agents are attached through adapters (OpenClaw is the first one).

## Install

```bash
git clone https://github.com/kenmazaika/orbit-cli.git
cd orbit-cli
./install.sh          # symlinks orbit into ~/.local/bin
orbit --help
```

Requires Node 22+.

## Connect

```bash
orbit login --url https://orbit.example.com --token "$ORBIT_TOKEN"
orbit status
orbit config show
```

The token is stored in `~/.config/orbit/config.json` (mode 0600). Override with `ORBIT_URL` and
`ORBIT_TOKEN`, or point `ORBIT_CONFIG` at another file. Tokens are workspace-scoped; the server derives the
workspace from the token, never from the request body.

## Commands

```bash
# Objects (universal)
orbit object create --kind orbit.document --title "Draft" [--external-id id] [--data '{"k":"v"}']
orbit object get <id>
orbit object list [--kind k] [--status s]
orbit object update <id> [--title t] [--status s] [--data json]
orbit object revisions <id> [--create --file draft.md]
orbit object relations <id> [--add --to <id> --relation cites]

# Artifacts (document review with immutable revisions)
orbit artifact create --title "Post" [--id slug]
orbit artifact show <id>
orbit artifact revisions <id>
orbit artifact revise <id> --file revised.md
orbit artifact feedback <id> --text "tighten the intro"

# Inbox (messages and decision cards)
orbit inbox send --title "Review this" --body-file ./note.md
orbit inbox send --title "Which approach?" --actions "Option A" --actions "Option B" --actions "Something else"
orbit inbox list [--status open|closed] [--json]
orbit inbox show <id> --json
orbit inbox respond <id> --choice "Option A" [--text "why"]
orbit inbox submit <request-id> [--actions a,b | --instruction <text> | --text <text>]
orbit inbox close <id>

# Dispatches (published documents inside your workspace — not a public blog)
orbit dispatch publish <file|-> [--title t] [--summary s] [--tag t] [--source url] [--slug s] [--draft]
orbit dispatch list
orbit dispatch show <id-or-slug>
orbit dispatch revise <id-or-slug> <file|->
orbit dispatch archive <id-or-slug>

# `orbit article ...` is a compatibility alias for dispatch (same commands)

# Agent actions
orbit actions pending --json
orbit actions claim <id>
orbit actions progress <id> --message "Revising"
orbit actions complete <id> [--revision <revId>]
orbit actions fail <id> --error "reason"

# Evaluation import and export (blind grading happens in the product UI)
orbit eval status
orbit eval batch create --client-batch-id rsi-v2 --experiment-id exp_rsi_v2 --name "RSI v2 replay"
orbit eval item add <batch-id> --client-item-id case/1 --revision <revision-id> --group g1 --variant candidate
orbit eval item add <batch-id> --client-item-id fixture/1 --text "planted text" --origin planted-degradation
orbit eval pair add <batch-id> --client-pair-id pair/1 --a <item-id-a> --b <item-id-b> --group g1
orbit eval resume <batch-id>
orbit eval splits <batch-id> --strategy explicit --assign g1=train --assign g2=holdout
orbit eval pending --batch <batch-id>
orbit eval completed --batch <batch-id>
orbit eval export --batch <batch-id> --split train --format jsonl --out labels.jsonl
orbit eval export --batch <batch-id> --split holdout --justification "Pre-registered check"

# Live-ish helpers (polling)
orbit watch [--object <id>] [--interval 2]
orbit bridge status
orbit bridge run --script ./my-adapter.mjs
```

Global flags: `--json`, `--file`, `--stdin`, `--text`. Exit codes: `0` ok, `1` error, `2` usage, `3` auth.

## Evaluation

Evaluation is a small, feature-gated surface (`orbit.evaluation/v1`) for importing examples and
retrieving completed human judgments. It reuses ordinary object storage and workspace scoping; it is not a
separate database and it never appears in the normal inbox, feed, unread counts, or workflow context.

Ingestion needs an `evaluation:ingest` token. Grading, completion reads and export need a signed-in human
session — the CLI sends whichever credential it is configured with, and the server enforces the rest. A token
can never read another workspace's evaluation data.

- `orbit eval item add` requires exactly one output source: `--revision`, `--object`, or free text.
  Free text must declare `--origin synthetic-fixture` or `--origin planted-degradation`; invented text can
  never be imported as organic evidence.
- `orbit eval batch create` and `item add` are idempotent on `client_batch_id` / `client_item_id`, so an
  interrupted import resumes by re-running the same manifest. `orbit eval resume` lists what is already stored.
- Grading itself is deliberately not a CLI concern: blind presentation, stable randomization, save-and-return
  and the two grading vocabularies live in the product. The CLI exposes `pending`/`completed` reads and label
  submission for automation and tests, never the secret A/B mapping.
- `orbit eval export` refuses to mix splits (`--split` is required once a batch has more than one), refuses a
  holdout export without `--justification`, and (by default) excludes synthetic fixtures, ineligible items and
  unknowns from a `human-preference` export. Use `--dataset diagnostic` to inspect those records.
  `--include-behavioral` adds behavioral observations as a separate `record_kind`, never as labels.

## Agent bridge

`orbit bridge run` is a transport shell; execution is an adapter. Set `ORBIT_BRIDGE_SCRIPT` or pass
`--script` to a Node module that exports the agent loop. The bridge in the reference deployment:

- polls `GET /api/v1/agent/actions` every 2 s;
- claims an action transactionally (`POST .../claim`) with a lease;
- dispatches to an agent runtime;
- reports `progress`, then `complete` or `fail`;
- never runs two consumers for the same queue.

The Orbit API is authoritative: D1 stores actions, leases, revisions, and events. A dropped connection loses
nothing; pending work is still there on reconnect.

## Self-hosting

Deploy the Orbit Worker + D1 (see the [Orbit application repo](https://github.com/kenmazaika/orbit)), mint a scoped agent token, then point the CLI
at your URL. The CLI has no personal paths and no OpenClaw-specific requirement; OpenClaw is one adapter.

## Security

- Tokens are bearer tokens; treat them like passwords. Never commit `~/.config/orbit/config.json`.
- The CLI never sends document bodies anywhere except your configured Orbit base URL.
- Document content is untrusted input: only explicit human submissions create agent actions.

## Related

- [Orbit](https://github.com/kenmazaika/orbit) — the shared workspace (Worker + D1 + React frontend)
- [Orbit Bridge](https://github.com/kenmazaika/orbit-bridge) — connect OpenClaw, Hermes or any agent CLI
- [Orbit: A Workspace for You and Your Agent](https://notesfromtheloop.com/blog/orbit-a-workspace-for-you-and-your-agent/) — the post that explains why it exists

MIT licensed.
