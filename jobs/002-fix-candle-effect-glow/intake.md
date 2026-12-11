DECISION: ACCEPT
COMPLEXITY: medium
RISK: medium
SURFACES: ui
RESCOPED: no

## Summary

- The request matches the **Glow Radius** control on Procedural Candle.
- A test render confirmed that the radius changes the glow, but the outer part of the reviewed area can receive little or no visible light.
- The fix will make changes in glow reach easier to see in the rendered preview and export while keeping light inside the reviewed area.

## Scope

Make the existing Glow Radius control produce a visibly wider or narrower glow on a representative illustration with nonzero brightness and Glow Intensity. Compare a small and a large radius at the same intensity through the normal workflow. An increase still requires review and approval before **Create Animation**. A zero radius or zero Glow Intensity should leave the flame without glow. Keep the work confined to Procedural Candle illumination. Flame redesign, changes to other lighting effects, and live rendering while editing settings are outside this fix.

## Why

The [inspector](apps/web/src/features/editor/inspector.tsx#L48) already exposes Glow Radius in source pixels, and the [renderer](packages/engine/lofi_animator/effects/procedural_candle.py#L152) uses it to set the light falloff within the reviewed footprint. The sampled frames show that the control works on a synthetic scene and that the glow fades well before the outer edge, which supports a focused fix and visual verification in one pull request. The exact conditions of the reported scene are unknown.

## Investigation artifact

```markdown investigation
## Source reviewed

The assigned job worktree was absent at intake. The target repository checkout was used read-only. Its HEAD and local `origin/main` both resolve to `698cefb`. The job folder contained no earlier intake report or user scene.

## Impacted paths and dependencies

- `apps/web/src/features/editor/inspector.tsx` and `candle-placement.tsx` expose Glow Radius and draw the static placement sketch. The radius is in source pixels, defaults to 100, and ranges from 0 to 1536.
- `packages/engine/lofi_animator/effects/procedural_candle.py` derives a feathered illumination footprint, applies exclusions and the optional grayscale receiver mask, then renders a moving falloff over the incoming frame. The falloff, available highlight headroom, receiver mask, and RGB quantization can all reduce the visible result. The current editor creates v2 candles. The v1 and v2 motion paths currently share the lighting calculation.
- `packages/engine/lofi_animator/models/project.py` and `apps/api/app/routers/projects.py` govern review. Increasing radius revokes approval and disables the layer until it is approved again. Settings changes invalidate completed media. A newly added candle starts with an empty saved mask, so opting into that mask as a receiver can suppress all illumination.
- `packages/engine/lofi_animator/animation/engine.py` provides the shared `Animation.frame` path. `apps/api/app/services/rendering.py` keys cached media on project settings, inputs, and optional effect cache identity. A rendering change needs to account for media cached under the same settings while preserving legacy renderer output and portable projects.

## Evidence and verification

A read-only v2 engine probe used default brightness and Glow Intensity, frozen motion, and a flat RGB 40 receiver without mask restrictions. On the horizontal centerline 60 px from the light center, a 40 px radius produced zero red-channel lift and a 100 px radius produced 5 levels of lift. At 80 px, the larger radius produced 1 level. This confirms radius response in the engine and illustrates weak outer falloff. The probe did not reproduce a total absence of glow or test browser playback.

`tests/test_procedural_candle.py` checks footprint growth and glow versus zero intensity. `apps/api/tests/test_procedural_candle_api.py` covers reapproval after radius growth. `apps/web/e2e/procedural-candle.spec.ts` checks radius editing and the explicit render workflow. Verify visible spread at two radii with the same intensity using the procedural candle fixture or verifier, then check the rendered preview at normal fit and the corresponding export. Preserve the reviewed bounds, protected pixels, grayscale receiver weighting, deterministic output, and zero-control behavior.
```
