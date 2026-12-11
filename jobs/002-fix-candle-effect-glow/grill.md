# Grill round 1

## Summary

- Glow Radius already changes the rendered reach. In the intake probe, a 100 px radius lifted the red channel by 5 levels at 60 px and 1 level at 80 px. The reported complete absence of glow remains unreproduced.
- The fix stays within the reviewed illumination footprint. Radius increases still require approval before Create Animation, and either zero glow control leaves the flame without glow.
- This round asks how visible the outer glow should be and how existing candles should adopt the fix while preserving saved renderer output.

```json decisions
{
  "done": false,
  "terms": [
    { "term": "Glow Radius", "def": "The outer reach of the candle's illumination in source pixels. The light fades toward the boundary.", "avoid": ["glow radio"] },
    { "term": "Illumination footprint", "def": "The reviewed area where candle glow may affect the artwork, after foreground protections and any enabled receiver mask are applied.", "avoid": [] }
  ],
  "questions": [
    {
      "id": "q1",
      "round": 1,
      "deps": [],
      "durable": false,
      "title": "How visible should the glow be farther from the wick?",
      "body": "At a fixed default Glow Intensity, a larger radius should visibly light more of the illustration at normal preview size. Both choices keep the light inside the reviewed footprint and fade it to zero at the edge.",
      "level": "check",
      "levelReason": "The choice sets the artistic target for the before-and-after render.",
      "options": [
        { "k": "A", "text": "Keep the light near the wick close to its current look. Make the outer spread visible on nearby artwork as the radius increases, with a soft fade.", "ratings": { "ux": "good", "correct": "good", "risk": "good", "cost": "mixed" } },
        { "k": "B", "text": "Make the wider glow a prominent lighting accent at default intensity. Let Glow Intensity dial that accent back for quieter scenes.", "ratings": { "ux": "mixed", "correct": "good", "risk": "mixed", "cost": "mixed" } }
      ],
      "rec": { "option": "A", "why": "It makes radius edits legible while preserving the candle's restrained look near the wick. Cost is the weakest axis because the falloff needs tuning against both the full-size artwork and the normal-fit preview." }
    },
    {
      "id": "q2",
      "round": 1,
      "deps": [],
      "durable": true,
      "title": "How should an existing candle adopt the corrected glow?",
      "body": "New candles can start with the corrected glow. Existing candles keep their saved appearance until an explicit edit adopts it. Both choices preserve the candle's saved flame motion and apply the existing approval rules if the footprint grows.",
      "level": "careful",
      "levelReason": "The adoption trigger determines when a saved candle's appearance changes on its next render.",
      "options": [
        { "k": "A", "text": "Adopt the correction when the user commits a different Glow Radius on an existing candle.", "ratings": { "ux": "good", "correct": "good", "risk": "mixed", "cost": "good" } },
        { "k": "B", "text": "Offer a separate Use Improved Glow action on existing candles. It keeps the current radius and lets the user adopt the new look independently of radius edits.", "ratings": { "ux": "mixed", "correct": "good", "risk": "good", "cost": "mixed" } }
      ],
      "rec": { "option": "A", "why": "The existing control gives users a direct path to the correction. Risk is the weakest axis because the first radius edit also changes the falloff, which can surprise someone fine-tuning a saved look." }
    }
  ]
}
```

```markdown investigation
## Source reviewed

Round 1 used the target checkout read-only because the assigned job worktree was absent. Its HEAD and local `origin/main` both resolve to `698cefb`. The job folder contained intake and investigation reports. The reporter's source image, saved project, and settings are unavailable.

## Rendering and review

- `apps/web/src/features/editor/inspector.tsx` exposes Glow Radius in source pixels, defaults it to 100 and permits 0–1536. `candle-placement.tsx` draws the static placement sketch. The effective illumination overlay comes from `ProceduralCandle.region_mask` via the layer mask endpoint in `apps/api/app/routers/projects.py`.
- `packages/engine/lofi_animator/effects/procedural_candle.py` builds the fixed feathered footprint, then applies the moving lighting field inside it. The shared broad falloff is `exp(-5 * normalized_distance_squared)` and contributes to both the halo and surface lighting. The feather and falloff attenuate together near the boundary. Highlight headroom, receiver-mask weights and RGB quantization can further reduce visibility. Preserve the existing footprint and its 8-bit weights, including zero coverage and fractional weights. A new candle starts with an empty saved mask, so explicitly restricting lighting to that mask can suppress all glow.
- `ProceduralCandleSettings.requires_review` in `packages/engine/lofi_animator/models/project.py` compares placement, growth, protections and receiver-mask mode. In `apps/api/app/routers/projects.py`, a required review disables the layer and revokes approval. A persisted layer change clears the stored render key. The current media endpoint serves the stored completed key, and the media route rejects outdated keys after settings change. Verify the adoption path clears completed media and still requires explicit Create Animation.

## Saved behavior and media identity

- The existing renderer values `procedural-candle-v1` and `procedural-candle-v2` select flame motion in `CandleMotion` and share the lighting formula. New studio candles and effect switches start at v2. The Activity UI currently writes v2 when a preset is selected, while ordinary numeric changes carry forward the saved renderer. A glow revision must preserve each prior flame-motion path and survive an Activity edit, project reopen and portable round-trip. Check the inspector's Activity selection logic and the API's new-layer and effect-switch defaults if introducing a renderer value.
- `packages/engine/lofi_animator/main.py` validates standalone reviewed `--procedural-candle` JSON using the same settings model. Saved project exports use the persisted layer settings. If the choice changes the HTTP schema, regenerate both checked-in API contracts under `apps/web/src/types/`. Check compatibility for older portable v1/v2 projects and for settings JSON without an explicit renderer.
- Preview and export share `Animation.frame` in `packages/engine/lofi_animator/animation/engine.py`. `apps/api/app/services/rendering.py` hashes the persisted project, source and masks plus any effect `cache_identity`. A persisted version change already contributes to the key. If changed pixels can be generated with identical serialized settings, use a distinct cache identity for the affected rendering path so a prior master cannot be reused for it.

## Evidence and verification

- The intake probe used v2, default Brightness and Glow Intensity, frozen motion and a flat RGB 40 receiver without mask restrictions. On the horizontal centerline 60 px from the light center, a 40 px radius produced zero red-channel lift and a 100 px radius produced 5 levels. At 80 px the larger radius produced 1 level. This establishes radius response on that receiver. Browser playback and the reporter's scene remain unverified.
- `scripts/verify_procedural_candle.py` supplies a reproducible illustration with dark and bright surfaces and a protected foreground vase. Its existing low/high glow comparison changes both radius and intensity and its direct fixture settings default to v1. Select the corrected path explicitly for a radius-only comparison. Hold seed, frame phase, wick, artwork, Brightness, Glow Intensity and mask settings fixed. Include a normal-fit browser preview and matching export alongside the pixel-level comparison.
- `tests/test_procedural_candle.py` covers footprint growth, glow versus zero intensity, protections, determinism and portable composition. `apps/api/tests/test_procedural_candle_api.py` covers reapproval after radius growth, export and portable reload. `apps/web/e2e/procedural-candle.spec.ts` covers editing the radius and explicitly rendering and exporting. Use the repository's fast verification tier and add focused evidence for visible spread, both zero-control frame identities against flame-only output, grayscale weighting, previous renderer parity and media invalidation on adoption. The generic verifier's strength-zero probe does not exercise the candle-specific glow controls.
```
