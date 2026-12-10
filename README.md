# @opencloud-eu/n8n-nodes-opencloud

> n8n community node for [OpenCloud](https://opencloud.eu/) — files, folders
> and shares against the OpenCloud API.

Built on top of [Libre Graph](https://github.com/opencloud-eu/libre-graph-api)
(metadata, sharing, drive enumeration) and OpenCloud WebDAV (content I/O,
copy, move, delete).

![Smoke workflow in the n8n editor — every operation in one chain](docs/smoke-workflow.png)

---

## Operations

| Resource | Operations |
| --- | --- |
| **Space** | List |
| **File** | Copy · Delete · Download · Move · Share · Upload |
| **Folder** | Copy · Create · Delete · List · Move · Share |
| **User** | Create · Delete · Get · Get Many · Update *(admin only)* |

## Trigger

> **Beta.** The trigger polls the space's activity log, which OpenCloud builds
> for display in the web UI, not for automation. It tells event types apart by
> the English wording of each activity, and relies on what OpenCloud records
> and how it pages the log. Any OpenCloud version may change these, and events
> may then be missed or get the wrong type. Don't build critical workflows on
> it.

**OpenCloud Trigger (Beta)** starts a workflow on new activity in a space
(and all its folders): files added, updated, deleted, moved or renamed,
shares, links and members added, updated or removed. It polls the space's
activity log on n8n's poll schedule and emits one item per new activity
(`event`, `recordedTime`, `id`, `spaceId`, `message`, `variables`). By default
(**Any Event**) it emits every activity; select event types to emit only those.

- Each activity is emitted once.
- Neither activating the workflow nor changing the space replays older
  activity, including activity while the workflow was inactive. After an n8n
  restart, or when a new version of an active workflow is published, the
  trigger catches up on what happened in between.
- A manual run ("Fetch Test Event") shows the 20 newest matching activities.
  With an event filter it looks at no more than the 500 newest activities.
  OpenCloud returns activities in the order it stored them, not strictly by
  time, so the manual run can miss an activity that was stored late.
- The credential's user must be allowed to read the space's activity log,
  e.g. a manager of a project space or the owner of a personal space.
- Delivery is best effort: OpenCloud keeps a limited number of activities,
  and an activity that is recorded more than ten minutes late is missed. A
  file that is added and deleted again between two polls shows up as deleted
  only.
- The event type is derived from the activity's English message template, as
  the activity log has no type field.

## Credentials

| Field | Notes |
| --- | --- |
| **Server URL** | e.g. `https://opencloud.example.com` |
| **User** | username or email |
| **Password** | app token (preferred) or account password — Basic auth |
| **Skip TLS verification** | accept self-signed or otherwise untrusted certs |

Generate an app token from your OpenCloud profile for automation use; account
passwords work for quick tests.

## Install

> **Status:** not yet published to npm. Once published, this will be installable
> from n8n's UI: **Settings → Community Nodes → Install →
> `@opencloud-eu/n8n-nodes-opencloud`**.

For now, install from source:

```bash
git clone https://github.com/opencloud-eu/n8n-nodes-opencloud.git
cd n8n-nodes-opencloud
pnpm install
pnpm build

# Then either:
#   a) symlink into your n8n custom-nodes directory
mkdir -p ~/.n8n/custom
ln -s "$(pwd)" ~/.n8n/custom/n8n-nodes-opencloud

#   b) or pack and install via the n8n UI
pnpm pack
# Settings → Community Nodes → Install → upload the .tgz
```

Restart n8n after either step.

---

## Development

Requires Node.js ≥ 20.15.

```bash
pnpm install
pnpm build        # compile to dist/
pnpm test         # vitest unit tests: mocked and fast, or against a real
                  # OpenCloud with OPENCLOUD_URL set (slower: the trigger
                  # tests create a project space and wait for activities)
pnpm test:e2e     # Playwright end-to-end (see below)
pnpm lint         # n8n-node lint, strict / Cloud-compatible
pnpm typecheck
```

### Docker dev loop

Pinned n8n in a container with this node mounted in; hot-reloads on `dist/`
changes via `N8N_DEV_RELOAD=true`:

```bash
pnpm build              # one-off before first start
docker compose up       # foreground
pnpm build:w            # in another terminal — tsc --watch
```

Open <http://localhost:5678> and log in as **admin@example.com / admin**.
Workflow editor → add node → search **OpenCloud**.

Reset to a clean DB:

```bash
docker compose down -v
```

### Sample workflow

`examples/smoke-test.workflow.json` exercises every operation against a real
backend (the chain shown at the top of this README). Patch it with your
credential id before importing:

```bash
./examples/apply-credentials.sh <credential-id> > /tmp/smoke.workflow.json
```

### End-to-end tests

`tests/e2e/smoke.spec.ts` is a Playwright test that automates the full path:
log in to n8n → create the credential → import the example workflow → run from
the manual trigger → assert success.

`tests/e2e/trigger.spec.ts` tests the OpenCloud Trigger. Its tests run
serially in a project space it creates and deletes again: the space picker, a
manual run, and an active workflow that fires once for a new upload without
replaying older activity. It waits for n8n's one-minute polls and takes about
two and a half minutes. To delete the space it calls OPENCLOUD_URL directly;
when the test runner cannot reach that URL, the space is only disabled.

For self-contained CI-style runs the compose file ships an OpenCloud service
under the `ci` profile:

```bash
docker compose --profile ci up -d
OPENCLOUD_URL=https://opencloud:9200 pnpm test:e2e
```

To target your own backend:

```bash
docker compose up -d
OPENCLOUD_URL=https://host.docker.internal:9200 pnpm test:e2e
```

Env vars: `OPENCLOUD_URL` (required), `OPENCLOUD_USER` /
`OPENCLOUD_PASSWORD` (default `admin`/`admin`), `N8N_URL` / `N8N_EMAIL` /
`N8N_PASSWORD` (defaults match the compose stack). On failure Playwright
saves traces, screenshots and videos to `test-results/`.

---

## License

MIT — see [`LICENSE.md`](./LICENSE.md). Copyright OpenCloud GmbH.
