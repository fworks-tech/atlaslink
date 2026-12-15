# Atlaslink design system

The living spec for the dashboard's visual identity, components and flows.
`docs/adr/ADR-015-design-system.md` records why it exists; this file records what
it is. The room (`/atlas` with a session open) is the reference surface: every
other screen follows its palette, its density and its tone.

## 1. Principles

1. **The room is the product.** One session, one surface. Everything else is
   reachable from it in one click, never stacked on top of it.
2. **Quiet until it matters.** Muted type and hairline borders carry the
   structure; accent, gold and status colours are reserved for the one thing the
   reader should act on.
3. **Say the next action.** Every empty state, error and parked question names
   what happens next and offers the control that does it.
4. **Same shape, same meaning.** A pill is always a status. A gold card always
   waits on a human. A violet outline always means the agent.

## 2. Tokens

Declared in `dashboard/src/app/globals.css`, mirrored in
`dashboard/src/design/tokens.ts` (a test fails if they diverge).

### Colour

| Token | Dark (identity) | Light | Use |
| --- | --- | --- | --- |
| `--background` | `#0a0e1a` | `#f5f7fc` | page |
| `--surface` | `#0f1526` | `#ffffff` | cards, panels |
| `--raised` | `#18203a` | `#eef1f9` | controls, hover rows |
| `--foreground` | `#e7ebf6` | `#10162b` | primary text |
| `--muted` | `#8b94ad` | `#5a6478` | secondary text |
| `--accent` | `#a78bfa` | `#6d28d9` | agent, primary action |
| `--gold` | `#f0b429` | `#b7791f` | human attention, parked ask |
| `--ok` | `#3ddc97` | `#0ca678` | succeeded, done |
| `--warn` | `#f0b429` | `#b7791f` | degraded, retry |
| `--danger` | `#ff6b6b` | `#e03131` | failed, destructive |
| `--line` | `rgba(255,255,255,.07)` | `rgba(16,22,43,.1)` | hairlines |

Tints follow a single rule: a tone at 10% for fills, 30–40% for borders, full
strength for text. No other opacities.

### Type

| Role | Size / line | Weight | Family |
| --- | --- | --- | --- |
| display | 28 / 34 | 600 | `--font-display` (Space Grotesk) |
| title | 20 / 28 | 600 | display |
| section | 16 / 24 | 600 | sans |
| body | 14 / 22 | 400 | sans |
| small | 13 / 20 | 400 | sans |
| micro | 11 / 16 | 500, uppercase, `tracking .12em` | sans |
| mono | 13 / 20 | 400 | `--font-mono` |

### Space, radius, elevation, motion

- Space: 4 · 8 · 12 · 16 · 24 · 32 · 48 (`gap-1` … `gap-12`). Cards use 16,
  page gutters 16 on phones and 32 from `sm`.
- Radius: `sm 8` (controls), `md 12` (rows, pills' containers), `lg 16` (cards),
  `xl 20` (the room, the composer), `full` (pills, avatars).
- Elevation: `--shadow-card` (one soft shadow, dark theme) and
  `--shadow-pop` (sheets, dialogs). No coloured shadows.
- Motion: 150 ms for hover/focus, 200 ms for reveal. Easing
  `cubic-bezier(.2,.8,.2,1)`. `prefers-reduced-motion` disables reveals.

## 3. Primitives

`dashboard/src/components/ui/` — every page composes these instead of styling
controls inline.

| Primitive | Anatomy | States |
| --- | --- | --- |
| `Button` | label, optional leading icon, `variant` primary/secondary/ghost/danger, `size` sm/md | hover, active, focus-visible ring, disabled, busy (spinner, label kept) |
| `IconButton` (planned) | 32/44 square, `aria-label` required | same as Button |
| `Card` | `surface`/`raised`, optional `interactive` | hover lift only when interactive |
| `Badge` | tone neutral/accent/gold/ok/warn/danger | static |
| `Field` | label, control, hint, error; `input`/`textarea`/`select` | focus ring, invalid, disabled |
| `SectionHeader` | micro eyebrow, title, description, actions slot | static |
| `EmptyState` | icon, title, body, one primary action | static |
| `Callout` | tone, icon, text, action | static |
| `Sheet` | right drawer, title, close, body | open/closed, focus trap, Esc |

Rules: controls are ≥44 px tall on phones; a view has at most one primary
button; destructive actions are `danger` and never the default focus.

## 4. Flows

### 4.1 Create account / sign in (`/login`)

One card, two modes. Fields: email, password, confirm (register only). Inline
validation on blur, one error summary above the button, `Enter` submits. On
success: `router.replace('/atlas?tour=1')` so the first session starts with the
tour. The card carries a short value line ("Ask Atlas. Together, live.") rather
than a marketing panel.

### 4.2 Profile (`/settings`, phase 3)

Tabs: Profile (display name, email), Appearance (theme), Agents (the agent
manager), Session (sign out). Display name is what the room shows for a human;
until a name is set, the room falls back to the email local part.

### 4.3 Project

Created inline from the sidebar (`+ New`, one field, Enter creates, optimistic
insert, Esc cancels). Each project row has two affordances: the name expands the
session tree, the `⤢` opens the project sheet. "inbox" is the default and is
never deletable.

The project sheet is the project's single home: title, session count, two tabs
(`sessions` — every session with its state; `workspace` — the shared canvas),
and one forward action, `Ask Atlas here`, which returns to the composer with the
project preselected. A project is never a dead end with an empty list.

### 4.4 Start a session

The composer is one large prompt field with the primary action `Ask Atlas`.
Project, agent, provider and model live under an `Options` disclosure, prefilled
with the last choice. Three suggestions, contextual to the selected project —
not a 13-item rotating list.

### 4.5 The room

Order of information, top to bottom: presence line (`2 humans · 3 agents`), the
thread, the approval gate, the composer. On desktop the people rail and the
delegation chain flank the thread; on phones the chain is hidden — the step list
already tells that story and the chat is the page. Diagram, inspector, agents
and workspace open from the toolbar (`Diagram`, `Agents`, `Workspace`), never
stacked under the thread.

The diagram fits itself from the live measured node boxes (not the library's
`fitView`, which runs before a sheet has a width). It refits when the graph
grows and stops the moment the reader pans or zooms.

### 4.7 The workspace

Reachable from the project sheet and from a session that belongs to a project.
Two columns: tree + history on the left, the open file or diff on the right,
commit box under it. Files render read-only in `<pre>`. An empty workspace says
when content will appear ("The first run lands here") instead of showing a blank
box.

### 4.6 First-run tour

Five steps, one sentence each, anchored to the element they describe:
composer → presence → thread → approval gate → diagram. `Esc` or `Skip` ends it;
`atlaslink:ui:tour` records completion; the header's `?` button replays it via
`/atlas?tour=1`.

## 5. Checklist for a new screen

- [ ] Composes primitives; no inline control classes, no hex, no palette utilities.
- [ ] One primary action; everything else secondary or ghost.
- [ ] Empty, loading and error states written in the product's voice.
- [ ] Works at 390 px without horizontal scroll; controls ≥44 px.
- [ ] Focus ring visible on every interactive element; `prefers-reduced-motion` respected.
- [ ] Both themes checked (`data-theme="dark"` and `"light"`).
