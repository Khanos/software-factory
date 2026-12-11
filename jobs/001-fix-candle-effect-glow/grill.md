# Grill round 1

## Summary

- The fix targets Procedural Candle’s **Glow Radius** after **Create Animation**.
- Intake measured a larger lit area at higher radii, but the outer glow was barely visible on bright artwork. The reported artwork and settings are unavailable.
- The reviewed illumination footprint, foreground exclusions, grayscale receiver masks, and flame-only behavior at zero radius or intensity remain part of the design.
- This round asks how saved candles should receive the fix and how visible the glow should be on near-white artwork.

```json decisions
{
  "done": false,
  "terms": [
    {"term": "Glow Radius", "def": "The distance in source pixels that Procedural Candle light can reach from its nominal light center, subject to the reviewed footprint and receiver coverage.", "avoid": ["glow radio"]},
    {"term": "illumination footprint", "def": "The reviewed, feathered area where candle light may affect artwork, with foreground exclusions and any enabled grayscale receiver mask applied.", "avoid": []}
  ],
  "questions": [
    {
      "id": "q1",
      "round": 1,
      "deps": [],
      "durable": true,
      "title": "How should saved candles get the glow fix?",
      "body": "New candles can use the improved glow by default. Existing candles must reproduce their saved output when reopened and rendered with their saved settings. What edit should switch an existing candle to the improved glow? Either choice keeps its saved flame motion and the existing footprint review rules.",
      "level": "careful",
      "levelReason": "The switch changes future renders of a saved layer and must survive portable save and reopen.",
      "options": [
        {"k": "A", "text": "Offer an explicit upgrade on saved candles. The user can keep editing with the original glow or choose the improved glow for that layer.", "ratings": {"ux": "good", "correct": "good", "risk": "good", "cost": "mixed"}},
        {"k": "B", "text": "Switch on the first edit to Glow Radius or Glow Intensity. Explain the change beside those controls on saved candles.", "ratings": {"ux": "mixed", "correct": "good", "risk": "mixed", "cost": "mixed"}}
      ],
      "rec": {"option": "A", "why": "An explicit upgrade lets someone fix a candle already in their project and gives them control over when its appearance changes. Cost is the weakest axis because it adds a legacy-only editor action and a saved transition to test."}
    },
    {
      "id": "q2",
      "round": 1,
      "deps": [],
      "durable": false,
      "title": "How visible should candlelight be on near-white artwork?",
      "body": "At a fixed Glow Intensity, a larger radius should visibly extend the light. Near-white surfaces have little room to brighten, so that extension can be difficult to see. Should those surfaces retain their existing highlight colors or show a warmer cast?",
      "level": "check",
      "levelReason": "This sets the visual acceptance bar for bright artwork and determines whether the glow may shift highlight colors.",
      "options": [
        {"k": "A", "text": "Require clearly greater reach on representative dark and midtone surfaces. Let the glow become subtle as surfaces approach white to preserve highlight color and texture.", "ratings": {"ux": "mixed", "correct": "good", "risk": "good", "cost": "good"}},
        {"k": "B", "text": "Also require visibly greater reach on representative near-white surfaces. Allow a gentle warm cast there while retaining texture and a smooth fade at the reviewed edge.", "ratings": {"ux": "good", "correct": "good", "risk": "mixed", "cost": "mixed"}}
      ],
      "rec": {"option": "A", "why": "This gives the radius a clear effect across much of an illustration while preserving the original highlights. UX is the weakest axis because a candle against an almost-white background may still look faint."}
    }
  ]
}
```

```markdown investigation
- The job worktree was absent. Source inspection used the clean main checkout at `698cefb`, which matched `origin/main`. The issue supplied no reproduction image or settings, so the exact reported failure remains unconfirmed.
- `apps/web/src/features/editor/inspector.tsx` persists `procedural_candle.glow_radius` in source pixels. `candle-placement.tsx` draws a static geometry guide. The source-derived Candle Light has a separate `Glow` control.
- `packages/engine/lofi_animator/effects/procedural_candle.py` builds a fixed, feathered footprint and composites moving light inside it. Intake’s in-memory `Animation.frame` probe measured red-channel gains at 50 and 75 pixels from the nominal light center. On flat RGB 128, the gains were 8 and 2 at radius 100, versus 15 and 9 at radius 160. On flat RGB 245, they were 1 and 0, versus 2 and 1. Pixels outside the effective mask were exact. Browser playback and the reported artwork remain unverified. The current headroom equation leaves saturated channels unchanged, so a visibility requirement near white may require a color change in addition to a falloff adjustment.
- `apps/api/app/routers/projects.py` creates a blank layer mask for a new Procedural Candle. Enabling **Restrict lighting to layer mask** while that mask is empty suppresses all illumination by design. The router uses `ProceduralCandleSettings.requires_review` in `packages/engine/lofi_animator/models/project.py` to revoke approval on footprint growth and placement changes. The current review check compares geometry and receiver settings. Glow intensity alone can change within approved coverage, and zero intensity reserves the configured footprint for review.
- Existing `procedural-candle-v1` and `procedural-candle-v2` share the lighting formula but have different motion behavior. Both editor creation paths default to v2, while settings without a renderer field default to v1. The Activity control explicitly writes v2 today. Any new glow identity or setting needs to preserve legacy deserialization and the intended motion behavior, including when Activity is edited. Changes to the HTTP schema require regenerating `apps/web/src/types/openapi.json` and `apps/web/src/types/api.generated.ts`.
- `Animation.frame` is the shared source for completed preview and export. `apps/api/app/services/rendering.py` keys cached media on serialized project settings, source pixels and masks, plus optional effect cache identities. A distinct persisted glow identity changes the cache key. Changing the formula under the same identity could reuse old media and change legacy rerenders once the cache is absent.
- `tests/test_procedural_candle.py` covers geometry, masks, motion, and overlap, but its glow assertion can pass with a barely visible change. Add focused reach evidence outside the flame, retain zero-control and receiver coverage checks, and verify legacy frame output. `apps/api/tests/test_procedural_candle_api.py` covers reapproval and completed media. `apps/web/e2e/procedural-candle.spec.ts` exercises saving the radius and creating animation. The fixture in `scripts/verify_procedural_candle.py` includes a dark wall, textured table, bright window, and protected foreground for reviewing the fade, highlight detail, and playback. Use the fast effect verification tier and retain a separate artistic review.
```
