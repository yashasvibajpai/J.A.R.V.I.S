# JARVIS Roam Phase 3 Plan — Replicating Roamies "Shows You How" & "Explains Anything"

**Proposed · 8 December 2026**
Reference behavior: [`KenKaiii/Roamies#jarvis-shows-you-how`](https://github.com/KenKaiii/Roamies#jarvis-shows-you-how) & [`#jarvis-explains-anything`](https://github.com/KenKaiii/Roamies#jarvis-explains-anything) (implemented independently under JARVIS's MIT license).

---

## Side-by-Side Comparison: Roamies vs. Current JARVIS Roam

| Capability | Roamies Target Behavior | Current JARVIS Roam | Operational Gap |
| :--- | :--- | :--- | :--- |
| **Input & Focus** | Ask via push-to-talk, region-lasso, or inline overlay input without leaving the app you're looking at. | Terminal-only input (`pnpm jarvis` REPL). | Alt-tabbing to the terminal shifts focus away from the target app and breaks flow. |
| **JARVIS Persona** | Glowing LED-dot globe (`jarvis.js`) that ripples with speech/thinking + cursor-following reticle. | Fixed bottom-right `440×114` HUD panel with 2D spinning rings. | Static corner panel; no cursor reticle or audio-reactive dot sphere. |
| **"Shows You How"** | Rings the exact button, **speaks the step**, and **waits for your click on that button** before auto-advancing. | Static box + manual **Next →** button; captions are not spoken in Roam turns yet. | Manual **Next** and silent captions break hands-free walkthroughs. |
| **"Explains Anything"** | Transparent full-screen **glowing ink canvas** (`ink.js`) with callout cards, arrows, numbered badges, and multi-line explanations anchored to screen items. | Single bounding box + **2-line** truncated caption inside the bottom-right HUD. | Explanations get cut off at 2 lines; no on-screen cards, arrows, or multi-item annotations. |
| **Permissions UX** | Clear onboarding when Screen Recording / Accessibility is missing. | Silent fallback or generic error if macOS TCC hasn't been granted/restarted. | Hard to tell if `JarvisRoam.app` or the parent terminal lacks Screen Recording permission. |

---

## Implementation Plan

### 1. Inline HUD Input, Voice Narration & Permission Preflight
- **Where:** `packages/desktop-macos/Sources/JarvisRoam/main.swift`, `packages/api/src/cli/jarvis-cli.ts`
- **Changes:**
  - Add an expandable **Ask text field** + **Push-to-Talk** button directly on `JarvisHudWindow` (emitting `{ "event": "ask", "question": "..." }` over stdio so you never have to switch back to the terminal).
  - Speak every Roam caption automatically via `CliVoiceSession` / `VoiceboxClient` when Voice Mode is active, cancelling speech on **Stop** or **Next**.
  - On startup, if `CGPreflightScreenCaptureAccess()` is `false`, show a clear **"Grant Screen Recording"** button in the HUD that opens `System Settings → Privacy & Security → Screen Recording` directly.

### 2. "JARVIS Shows You How" — Click-to-Advance & Cursor Reticle
- **Where:** `packages/desktop-macos/Sources/JarvisRoam/main.swift`, `packages/api/src/engine/RoamEngine.ts`
- **Changes:**
  - When `state == "wait"` and a target `screenRect` is active, attach a read-only global mouse monitor (`NSEvent.addGlobalMonitorForEvents(matching: .leftMouseDown)`).
  - If the click lands inside the highlighted target (+12px tolerance), emit `{ "event": "target_clicked" }` → `RoamController` waits ~350ms for UI settle, captures a fresh snapshot, verifies the screen changed, and automatically shows the next step (keeping **Next →** as keyboard/fallback).
  - Add a subtle click-through cursor reticle option that follows the pointer when Roam is actively guiding.

### 3. "JARVIS Explains Anything" — Full-Screen Glowing Ink Canvas
- **Where:** `packages/api/src/engine/RoamEngine.ts`, `packages/desktop-macos/Sources/JarvisRoam/main.swift`
- **Changes:**
  - Extend `RoamStepResponse` with `annotations?: RoamAnnotation[]` supporting:
    - `box` / `ring`: highlight a control or screen region
    - `arrow`: curved glowing cyan arrow from a card to a target
    - `card`: floating multi-line explanation card (title + body + optional bullet list) positioned near the target without overlapping it
    - `badge`: numbered step markers (`1`, `2`, `3`)
  - Upgrade `HighlightOverlayWindow` into a full-display transparent click-through `NSWindow` (`ignoresMouseEvents = true`, `sharingType = .none`) rendering all validated annotations with glowing cyan ink.

### 4. LED-Dot Globe Orb & Region/Lasso Selection
- **Where:** `packages/desktop-macos/Sources/JarvisRoam/main.swift`, `packages/api/src/services/RoamDesktopClient.ts`
- **Changes:**
  - Replace the 2D rings in `JarvisHudWindow` with a CoreGraphics/CoreAnimation **LED-dot sphere** that ripples smoothly during `SCANNING`, `SPEAKING`, and `GUIDING` states.
  - Add a **Region** button (drag-to-crop marquee on screen) so you can circle any chart, error message, or UI area and ask `"Explain this"`—sending a crisp high-res crop alongside the full-screen context.
