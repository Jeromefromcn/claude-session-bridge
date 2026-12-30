# Web UI "Hide from web" (`/bgs off`) — Design

- Status: **approved (2026-12-29)**
- Date: 2026-12-29
- Covers: FR-10 (web-side hide action), FR-5.7 (hidden-session enforcement), parts of FR-6
- Source of truth: [requirements.md](../../requirements/requirements.md), [roadmap.md](../../roadmap.md)
- Predecessors: [Spec 3 design](2026-12-29-bgs-visibility-design.md),
  [Spec 4 design](2026-12-29-mobile-web-ui-design.md)
- Supersedes: Spec 3 non-goal "Visibility toggling from the web UI/API (decision C7)";
  requirements open-question 15 ("controlled from VS Code chat `/bgs` only; no web/API
  toggle endpoint")

## 1. Intent

Let the user hide a `/bgs`-visible session from the web UI itself ("operation `/bgs off`
from web-ui"), without opening VS Code. Hiding has exactly the same semantics as the
VS Code `/bgs off` command: the session disappears from the web UI/API, while the
worker, in-flight turn, pending prompts, transcript, and extension chat stay untouched.

Re-showing stays VS Code-only (`/bgs on`), because hidden sessions are intentionally
invisible and unreachable through the web API.

## 2. Goals and non-goals

### Goals

- Add a discoverable control on the web session detail view that hides the session.
- Add one web API endpoint that applies the same visibility state transition as
  `/bgs off`, reusing the existing host/origin/CSRF guards and 404 semantics.
- After hiding, the web UI returns to the session list with a clear notice telling the
  user to use `/bgs on` in VS Code to show it again.
- Keep the existing boundary: hidden sessions return 404 on every web route; no
  web-side un-hide.

### Non-goals

- Web-side un-hide / toggle-on / hidden-session list.
- Intercepting `/bgs` text typed in the web message composer (option A, rejected: the
  composer is for messages to Claude; hidden sessions are not reachable from web).
- Changing VS Code `/bgs` command behavior, feedback frames, or the daemon Unix-socket
  protocol (no new daemon message types or version bump).
- Any change to worker lifetime, pending prompt handling, or transcripts.

### Anti-goals

- Letting a hidden session remain readable/messagable/answerable through the web API
  after hide succeeds.
- Emitting synthetic local-command feedback frames to the extension for a web-initiated
  hide (only the VS Code `/bgs` command does that).
- Forwarding anything to the worker/model when hiding.

## 3. Approaches (chosen: B)

| Approach | Trade-off |
|---|---|
| A. Intercept `/bgs` text in the web composer | Consistent with VS Code, no new UI, but hard to discover on a phone, confusing semantics for the message box, and typos become chat messages. |
| B. Dedicated "Hide" control + dedicated API endpoint (chosen) | Discoverable, clear one-tap action; reuses existing API guards and visibility enforcement; small backend addition. |
| C. Both A and B | More surface than the minimal mobile UI needs; A remains rejected. |

## 4. Decisions

1. **Endpoint:** `POST /api/sessions/:id/hide` with an empty JSON body `{}` (existing
   `POST` content-type guard requires `application/json`). It follows the verb style of
   `/messages` and `/respond`.
   - Visible, alive or dead session: set `bgsVisible = false`, return `200 { "ok": true }`.
   - Unknown or already-hidden session id: `404 { "error": "session not found" }` (same
     body as all other hidden/unknown routes; no existence leak).
   - Other methods: `405 { "error": "method not allowed" }`.
   - Existing host allow-list, Origin check, and body-size rules apply unchanged.
   - Hiding works even if the worker is not running (visibility is session metadata, per
     Spec 3 C3); it does not require `session.alive`.
2. **State transition in `Session`:** extract a helper used by both paths, e.g.
   `setBgsVisible(next, { client })` that updates `bgsVisible`, bumps `updatedAt` only
   when the value changes, and logs
   `bgs_command session=<id> client=web action=off visible=false` for web hides.
   `handleBgsCommand` keeps its existing behavior and feedback-frame sequence unchanged.
   No synthetic frames are sent to any extension connection for web hides.
3. **UI control:** a small "Hide" button in the detail view header (shown only while a
   session detail is open), `aria-label="Hide this session from the web UI"`.
   - Tapping asks for confirmation (`window.confirm`) before calling the endpoint,
     because the only way back is VS Code `/bgs on`.
   - On `200`: clear `state.selectedId`/detail state, switch to the sessions view,
     refresh the list, and show a transient notice:
     `Session hidden from the web UI. Use /bgs on in VS Code to show it again.`
   - On `404` (already hidden): same return-to-list and notice, no error banner.
   - On other errors: stay on the detail view and show the error banner.
   - Button is disabled/no-op while another action is in flight or no session is selected.
4. **Message composer unchanged:** web message text that looks like `/bgs ...` keeps
   being forwarded as a normal message (Spec 3 C9 still holds).
5. **Requirements/docs:** amend FR-10 with a web-hide requirement (FR-10.8) and update
   open-question 15 to record that hiding is available from the web UI while un-hide
   remains VS Code-only. Spec 3's non-goal stays as historical record; this design
   supersedes it.

## 5. Test plan

Automated (`node --test test/*.test.mjs`):

- **API (`test/web-api.test.mjs`):**
  - `POST /api/sessions/:id/hide` on a visible session returns 200 `{ok:true}`; session
    leaves `GET /api/sessions`; `GET` detail, `POST messages`, and `POST respond` then
    return the same 404 body as an unknown id.
  - Worker receives no frames from hide; worker/session stays alive.
  - Pending prompt survives hide and becomes visible/answerable again after the
    extension re-enables `/bgs on` (or direct state flip in the same scenario shape).
  - Hide on unknown and already-hidden ids returns 404; wrong content-type returns 415;
    non-POST returns 405.
- **Daemon/session (`test/bgs.test.mjs` or `test/daemon-bridge.test.mjs`):**
  - Web hide updates `bgsVisible`/`updatedAt`, logs the action, sends no extension
    frames; subsequent extension `/bgs status` reports hidden.
- **Web UI behavior (`test/web-ui-behavior.test.mjs`):**
  - Hide button exists and is only shown in detail view; confirming calls
    `POST /api/sessions/:id/hide`, returns to the list, and shows the notice; declining
    makes no request; a 404 also returns to the list with the notice; other failures
    show an error and keep the detail view.

Manual verification: loopback/curl check of the endpoint and a real browser click-through
(hide → list refresh → `/bgs on` in VS Code → session reappears with pending state
intact), recorded under `docs/verification/`.

## 6. Expected file touch list

- `src/daemon/session.mjs` — shared visibility-setter helper.
- `src/daemon/web.mjs` — `POST /api/sessions/:id/hide` route.
- `web/index.html` — Hide button, confirm, hide flow, notice.
- `test/web-api.test.mjs`, `test/web-ui-behavior.test.mjs`, `test/bgs.test.mjs` (or
  `test/daemon-bridge.test.mjs`) — tests.
- `docs/requirements/requirements.md`, `CHANGELOG.md`, `docs/verification/` — requirement amendment
  and verification record.
