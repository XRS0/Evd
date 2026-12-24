import React from "react";
import { cn } from "@/src/lib/utils";

export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(
  ({ className, ...props }, ref) => (
    <select ref={ref} className={cn("field", className)} {...props} />
  ),
);
Select.displayName = "Select";
