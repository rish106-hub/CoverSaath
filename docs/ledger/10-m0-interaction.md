# M0 — Single-input interaction system (cross-cutting)

Ledger doc: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · Status: for review 1-17 Jan 2027

## Feature

every flow can be finished with one input device.

## Specifics

laptop first. The primary modes are keyboard-only and pointer-only. Touch and swipe come with mobile later.

## Requirements

1. Every choice is a pickable control (chip, segmented control, card, toggle), not free text. Free text is used only for names, the memory dump and chat.
2. **Keyboard:**
   - `j/k` or arrows move;
   - Enter confirms;
   - Esc goes back;
   - number keys 1-9 pick an option on any choice step;
   - `n` is next;
   - `?` shows the key map;
   - the reuse base is `src/lib/shortcuts.ts` (`usePageShortcuts`) and the cmdk palette.
3. **Pointer:**
   - every action has a visible target ≥ 32 px;
   - a "next" button is always in the same spot;
   - no hover-only actions;
   - typed shortcuts are never needed.
4. Focus moves on its own to the next unanswered item.

## Build list

- a `ChoiceStep` primitive (picks via number keys, `aria-pressed`, auto-advance);
- a `FlowShell` (fixed next/back, progress, Esc);
- a per-flow input-switch counter in dev builds.

## How it functions

See Requirements and Build list.

## How it performs

- a keypress gets visible feedback in ≤ 50 ms;
- a step changes in ≤ 150 ms;
- nothing on a choice step makes a network call.

## Pass

- for every M1-M5 flow, a Playwright keyboard-only run and a pointer-only run both finish;
- input switches per flow ≤ 1 (free text only);
- axe has no serious violations.

## Fail

any step that needs the mouse in a keyboard run, or the keyboard in a pointer run (other than free text). Any hover-only control.

## Ideal output

onboarding with 4 members is finished by pressing `1`, `Enter` ×N, typing two relationship picks with number keys, and `Enter`; no mouse touched.

## Consultant rationale

ADHD-friendly, low friction. Every device switch is a context switch that loses users mid-setup. This is a product requirement, not polish.

## Data it needs

Open for review week R (1-17 Jan 2027).

## Privacy class

Open for review week R (1-17 Jan 2027).

## Advisor questions

Open for review week R (1-17 Jan 2027).

## Cards

Board: see docs/ledger/91-board-spec.md (module:m0)
