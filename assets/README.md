# Branding assets

Place your agency's branding bookends here:

- `intro.mp4` — a short (~3s) opening hook prepended to every clip.
- `outro.mp4` — a short (~3s) closing/branding card appended to every clip.

Both are optional. If a file is missing, the publisher **synthesizes a plain
3-second placeholder card** at stitch time (and logs that it did so) so the
pipeline still produces a complete video. Supply your own MP4s to replace them.

Any resolution/codec is fine — the publisher normalizes each bookend to
1080×1920 / 30fps / H.264 / AAC before concatenation.

> These bookends are for **branding and creator credit only**. They are not a
> content-fingerprinting or originality-evasion mechanism.
