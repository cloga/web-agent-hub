# StackChan voiceprints

The gateway analyzes up to 12 seconds per turn. It extracts one embedding for a short, unbroken reply and at most eight for longer or separated speech. Pauses, optional ASR sentence boundaries, and sliding windows give approximate speaker ranges. Strongly conflicting segments or a narrow lead between enrolled voices (`STACKCHAN_VOICEPRINT_MIN_MARGIN`, default `0.05`) can leave a turn unattributed. This cannot separate overlapping mono audio into independent tracks.

A turn with at least one clear match can pass `enrolled_only`. Multi-speaker or uncertain turns do not contribute adaptive samples or refresh the remembered speaker. Record enrollment samples alone. Mixed and clearly mismatched samples are refused before changing the profile.

The Web voiceprint panel shows the last eight recognition records, including time ranges, scores and the decision reason. It does not show transcript text, audio, or voice vectors.
