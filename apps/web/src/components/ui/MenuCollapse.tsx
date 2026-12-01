import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

/** Smooth vertical accordion collapse container used inside dropdown menus. */
export function MenuCollapse({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div
      aria-hidden={!open}
      className={cn(
        "grid transition-[grid-template-rows] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
        open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
      )}
    >
      <div className="min-h-0 overflow-hidden">
        <div
          className={cn(
            "transition-[opacity,visibility] duration-200",
            open ? "visible opacity-100" : "invisible opacity-0",
          )}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
