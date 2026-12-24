import React from "react";
import { cn } from "@/src/lib/utils";

export type BadgeProps = React.PropsWithChildren<React.HTMLAttributes<HTMLDivElement> & {
  variant?: "default" | "secondary" | "destructive" | "outline" | "success";
}>;

function Badge({ className, variant = "default", ...props }: BadgeProps) {
  return (
    <div
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-bold leading-none",
        {
          "border-primary/15 bg-primary/10 text-brand":
            variant === "default",
          "border-divider bg-secondary text-secondary-foreground":
            variant === "secondary",
          "border-destructive/20 bg-destructive/10 text-destructive":
            variant === "destructive",
          "border-divider text-content-muted": variant === "outline",
          "border-success/20 bg-success/10 text-success":
            variant === "success",
        },
        className
      )}
      {...props}
    />
  );
}

export { Badge };
