Source: https://github.com/stackedlol/ascii-sharks
Author: stackedlol
Revision: c521e24a787e6d4cc460d4cf2b9815f25e4fe453

math.ts and species.ts are preserved without modification. The local world.ts patch extends tap reactions with sustained avoidance for nearby fish and curved escape turns for sharks. The local renderer.ts patch draws the expanding ripple on the character grid, scales wakes with elapsed time and repaints the opaque background and grid every frame to prevent trails after context loss. This snapshot contains no upstream LICENSE file. No license designation has been added or inferred here.

The local controller in src/ocean-controller.js exposes the standalone AsciiOcean canvas API, including start/stop, resizing, visibility, context restoration and disposal. scripts/build-ocean.cjs strips TypeScript with Node.js and bundles these sources into docs/ocean.js without third-party build packages. Application controls and foreground gestures are not part of the ocean bundle.
