import { GrainGradient } from "@paper-design/shaders-react";
import { usePrefersReducedMotion } from "../../hooks/useAmbientEffects";

/**
 * Ambient grain-gradient backdrop for the new-conversation empty state.
 * Paper Shaders takes explicit hex colors, so this stays on-palette
 * (obsidian canvas, bronze, primary champagne) instead of a preset.
 * Masked to a soft pool behind the orb/greeting and kept dim; frozen
 * under prefers-reduced-motion.
 */
export default function NewConvBackdrop() {
  const reducedMotion = usePrefersReducedMotion();
  return (
    <GrainGradient
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full opacity-45 [mask-image:radial-gradient(ellipse_62%_52%_at_50%_44%,black,transparent_72%)]"
      colorBack="#09090b"
      colors={["#16161b", "#b6945f", "#cabca5", "#202128"]}
      shape="blob"
      softness={0.85}
      intensity={0.35}
      noise={0.45}
      speed={reducedMotion ? 0 : 0.35}
    />
  );
}
