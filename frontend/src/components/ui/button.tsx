import React from "react";
import { cn } from "@/src/lib/utils";

const variants = {
  default: "bg-primary text-primary-foreground hover:bg-action-hover active:bg-action-pressed",
  destructive: "bg-destructive-fill text-destructive-foreground hover:brightness-90 active:brightness-80",
  outline: "border border-input bg-panel text-content hover:border-brand hover:bg-accent active:bg-nav-active",
  secondary: "bg-secondary text-secondary-foreground hover:bg-nav-active hover:text-nav-ink active:bg-divider",
  ghost: "hover:bg-accent hover:text-accent-foreground active:bg-nav-active",
  link: "text-brand underline-offset-4 hover:underline",
};
const sizes = {
  default: "min-h-11 px-4 py-2",
  sm: "min-h-10 rounded-lg px-3 py-1.5 sm:min-h-9",
  lg: "min-h-12 px-6 py-3",
  icon: "size-11 shrink-0",
};

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: keyof typeof variants;
  size?: keyof typeof sizes;
}

// Links and native buttons use the same presentation without nesting interactive elements.
export function buttonVariants({
  variant = "default", size = "default", className,
}: Pick<ButtonProps, "variant" | "size" | "className"> = {}) {
  return cn(
    "focus-ring inline-flex max-w-full items-center justify-center gap-2 rounded-xl text-sm font-semibold leading-5 transition-colors disabled:pointer-events-none disabled:opacity-50 [&>svg]:shrink-0",
    variants[variant], sizes[size], className,
  );
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, ...props }, ref) => (
    <button ref={ref} className={buttonVariants({ variant, size, className })} {...props} />
  ),
);
Button.displayName = "Button";
