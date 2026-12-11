DECISION: ACCEPT
COMPLEXITY: medium
RISK: medium
SURFACES: ui
RESCOPED: no

## Summary

- Interpreted “glow radio” as the **Glow Radius** control on Procedural Candle.
- An in-memory render confirmed that radius changes the illuminated area, but the outer glow becomes faint and can disappear into 8-bit rounding on bright artwork.
- Accepted a focused fix for visible, radius-dependent glow within the reviewed illumination area.

## Scope

Make **Glow Radius** visibly change how far Procedural Candle light reaches after approval and **Create Animation**. Verify that increasing the radius extends the visible glow on representative artwork in preview and export. Keep zero radius or zero Glow Intensity as flame-only settings. Preserve saved legacy output, grayscale receiver masks, foreground exclusions, and reapproval when the footprint grows or moves. Source-derived Candle Light and live rendering while editing are out of scope.

## Why

The editor sends **Glow Radius** to the Procedural Candle renderer, whose falloff and highlight handling can leave much of the reviewed area with a very small color change. Existing tests check that the mask grows and that lighting changes some pixels, leaving room for a focused regression check of visible reach in the shared render path. [Editor control](apps/web/src/features/editor/inspector.tsx#L48) · [Light calculation](packages/engine/lofi_animator/effects/procedural_candle.py#L152) · [Renderer tests](tests/test_procedural_candle.py#L82)

## Investigation artifact

```markdown investigation
- Reviewed the repository checkout at `origin/main` (`698cefb`). The supplied job worktree directory was absent. The issue supplied no reproduction image or settings, so the exact reported failure remains unconfirmed.
- `apps/web/src/features/editor/inspector.tsx` persists `procedural_candle.glow_radius` in source pixels. `candle-placement.tsx` draws a static geometry guide. The source-derived Candle Light has a separate `Glow` control.
- `packages/engine/lofi_animator/effects/procedural_candle.py` builds a fixed, feathered footprint and composites moving light inside it. The exponential falloff, limited highlight headroom, and 8-bit output can suppress outer glow. A read-only `Animation.frame` probe using defaults apart from wick placement, seed, and radius measured red-channel gains 50 and 75 pixels from the nominal light center. On flat RGB 128, the gains were 8 and 2 at radius 100, versus 15 and 9 at radius 160. On flat RGB 245, the corresponding gains were 1 and 0, versus 2 and 1. Pixels outside the effective mask were exact in all probe cases. Browser playback and the reported artwork were unverified.
- `apps/api/app/routers/projects.py` creates a blank layer mask for a new Procedural Candle. Enabling **Restrict lighting to layer mask** while that mask is empty suppresses all illumination by design. Preserve that boundary when diagnosing missing glow. The same router uses `ProceduralCandleSettings.requires_review` in `packages/engine/lofi_animator/models/project.py` to revoke approval on footprint growth and placement changes.
- `packages/engine/lofi_animator/animation/engine.py` provides the shared frame path for completed preview and export. Keep renderer identities compatible with portable projects, deterministic loop endpoints, and exact pixels outside approved coverage. Check that the falloff stays smooth near the boundary and that overlapping lights retain highlight detail.
- `tests/test_procedural_candle.py` is the focused place to verify rendered reach outside the flame, zero controls, and receiver coverage. `apps/api/tests/test_procedural_candle_api.py` covers reapproval and completed media. The browser test `apps/web/e2e/procedural-candle.spec.ts` already exercises saving the radius and creating animation. Use the repository’s fast effect verification tier and review the result on representative artwork.
```
