import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/cn";

export type ButtonVariant =
  | "primary"
  | "secondary"
  | "coastal"
  | "ghost"
  | "subtle"
  | "danger"
  | "destructive"
  | "bare";
export type ButtonSize =
  | "sm"
  | "md"
  | "lg"
  | "icon-2xs"
  | "icon-xs"
  | "icon-sm"
  | "icon-md"
  | "auto";

/**
 * Core button. One pill radius + one size scale for the whole app:
 * touch-first on mobile (bigger targets), compact from `md` upward.
 *
 *  size      mobile      >= md
 *  sm        34px        32px
 *  md        38px        36px
 *  lg        42px        40px
 *  icon-2xs  28x28       24x24
 *  icon-xs   26x26       20x20
 *  icon-sm   34x34       32x32
 *  icon-md   38x38       36x36
 *
 * Mobile targets are deliberately LARGER than desktop: fingers need
 * ~34px+ to avoid mis-taps (hover-revealed desktop icons stay compact).
 */
/** Shared chrome for icon/toolbar buttons (header, drawer, composer). */
export const TOOLBAR_BTN =
  "border border-white/[0.08] bg-transparent text-zinc-300 hover:bg-white/[0.06] hover:text-zinc-100";

const BASE =
  "inline-flex items-center rounded-full font-medium whitespace-nowrap select-none " +
  "outline-none transition-[color,background-color,border-color,box-shadow,filter,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] " +
  "focus-visible:ring-2 focus-visible:ring-agy-accent/40 " +
  "disabled:opacity-45 disabled:pointer-events-none";

const VARIANTS: Record<ButtonVariant, string> = {
  primary:
    "bg-agy-accent text-zinc-950 hover:brightness-110 active:brightness-95 shadow-sm",
  secondary:
    "bg-agy-surface text-zinc-100 border border-white/[0.09] hover:bg-agy-elevated hover:border-white/[0.14]",
  coastal:
    "bg-agy-secondary-surface text-coastal-200 border border-agy-secondary/35 hover:bg-agy-secondary-deep/25 hover:border-agy-secondary/55",
  ghost: "text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]",
  subtle: "bg-white/[0.05] text-zinc-300 hover:bg-white/[0.09] hover:text-zinc-100",
  danger: "text-rose-300 hover:text-rose-200 hover:bg-rose-500/12",
  destructive: "bg-rose-500 text-white hover:bg-rose-400 shadow-sm",
  /** No colour/hover classes at all — caller supplies the full palette. */
  bare: "",
};

// Pixel-based so the scale never shifts with the root font-size
// (index.css keeps 1rem = 14.5px on mobile, 16px from md up).
const SIZES: Record<ButtonSize, string> = {
  sm: "h-[34px] px-[12px] gap-[4px] text-[12px] md:h-[32px] md:px-[12px] md:text-[12px]",
  md: "h-[38px] px-[14px] gap-[6px] text-[13px] md:h-[36px] md:px-[14px] md:text-[13px]",
  lg: "h-[42px] px-[16px] gap-[6px] text-[13.5px] md:h-[40px] md:text-[13.5px]",
  "icon-2xs": "h-[28px] w-[28px] md:h-[24px] md:w-[24px]",
  "icon-xs": "h-[26px] w-[26px] md:h-[20px] md:w-[20px]",
  "icon-sm": "h-[34px] w-[34px] md:h-[32px] md:w-[32px]",
  "icon-md": "h-[38px] w-[38px] md:h-[36px] md:w-[36px]",
  /**
   * No size classes — caller supplies height/padding/text size.
   * For composite rows (rich menu items, tree rows, micro chips, tabs with
   * custom touch targets) that cannot fit the fixed scale above.
   * Everything else from BASE (pill radius, focus ring, disabled) still applies.
   */
  auto: "",
};

const ALIGN = {
  center: "justify-center",
  start: "justify-start",
  between: "justify-between",
  end: "justify-end",
} as const;

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Horizontal content alignment. Use this instead of `justify-*` in className. */
  align?: keyof typeof ALIGN;
  /** Stretch to the container width (icon sizes unaffected). */
  fullWidth?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = "ghost",
    size = "md",
    align = "center",
    fullWidth = false,
    className,
    type = "button",
    ...rest
  },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(
        BASE,
        ALIGN[align],
        VARIANTS[variant],
        SIZES[size],
        size !== "auto" && "active:scale-[0.97]",
        fullWidth && "w-full",
        className,
      )}
      {...rest}
    />
  );
});
