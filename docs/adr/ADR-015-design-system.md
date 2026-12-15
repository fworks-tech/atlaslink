# ADR-015 — One design system for the Atlaslink dashboard

- **Status:** accepted
- **Date:** 2026-12-14
- **Deciders:** the-room (design), fabio (product)

## Context

The dashboard grew surface by surface: the composer, the diagram, the cost
page and the room each invented their own spacing, control sizes and colours.
Measured in the tree today:

- 59 raw `<button>` elements, each carrying its own padding, hover and focus
  classes — the same "primary action" renders at three different heights.
- 28 hardcoded hex values plus `text-amber-300` / `bg-amber-400` / `bg-green-400`
  utilities outside the token layer. They ignore `[data-theme="light"]` and drift
  from the identity palette the room introduced.
- Two styling systems in the same tree: Tailwind over CSS variables for most of
  the UI, and Mantine primitives (`Burger`, `Drawer`, `Tooltip`, `Group`, `Text`)
  that bring Mantine's own spacing and colours. Nothing reconciles them.
- `/atlas` renders the session twice: `RoomView` plus a `<details>` block that
  still mounts `SessionList`, `SessionThread`, `ChatComposer`, `SocietyDiagram`
  and `ApprovalInbox`. A reader meets seven competing regions before the
  composer, and three of them answer the same question ("what is happening in
  this session?").
- The identity palette only exists in the room. The OS preference decides the
  first paint, so a light-mode visitor meets a product whose landing page is dark.

## Decision

1. **One token layer.** `dashboard/src/app/globals.css` declares the palette,
   radii, spacing, type scale, elevation and motion as CSS custom properties for
   both themes. `dashboard/src/design/tokens.ts` exports the same values for
   JavaScript (Mantine theme, charts, tests). A test parses `globals.css` and
   fails when the two disagree, so the pair cannot drift.
2. **Dark is the identity, light is the accommodation.** The first paint is dark
   regardless of `prefers-color-scheme`; the stored choice (`atlaslink:ui:theme`)
   still wins and `[data-theme="light"]` keeps a full, contrast-checked palette.
3. **Primitives before pages.** `dashboard/src/components/ui/` owns Button,
   Card, Badge, Field, SectionHeader, EmptyState, Callout and Sheet
   (`IconButton` is planned, not yet implemented).
   Pages compose primitives; a page never styles a control inline. The
   primitives consume tokens only — no hex, no Tailwind palette utilities.
4. **One surface per question.** A session has exactly one primary surface (the
   room). The diagram, the inspector and the agent manager are secondary: they
   open on demand, in a tab or a sheet, never as a permanent block under the
   thread.
5. **Teach by using.** A first-run tour (skippable, replayable) walks a new
   account through composer → room → approval gate → presence. Every empty
   state names the next action instead of describing the absence.

## Consequences

- New pages inherit the identity by composing primitives; the cost of a new
  screen drops to layout only.
- Mantine stays for behaviour that is genuinely hard (focus-trapped modal,
  tooltip positioning) but must render through the theme bridge in
  `dashboard/mantine-theme.mjs`; Mantine components may not introduce colours
  of their own.
- A palette change edits `globals.css` and `tokens.ts` together (the parity
  tests fail when they diverge); accent or gold changes also update
  `dashboard/mantine-theme.mjs`. Validate with
  `npx vitest run src/design/tokens.test.ts` from `dashboard/`.
- The room's look is the reference: `docs/design/system.md` is the living spec
  and the source of truth for tokens, primitives and flow rules.
