import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

/** Smooth vertical accordion collapse container used inside dropdown menus. */
export function MenuCollapse({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div
      aria-hidden={!open}
      inert={!open}
      className={cn(
        "grid transition-[grid-template-rows] ease-[cubic-bezier(0.22,1,0.36,1)]",
        open ? "duration-200 grid-rows-[1fr]" : "duration-150 grid-rows-[0fr]",
      )}
    >
      <div className="min-h-0 overflow-hidden">
        <div
          className={cn(
            "transition-[opacity,visibility]",
            open ? "duration-200 visible opacity-100" : "duration-150 invisible opacity-0",
          )}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
