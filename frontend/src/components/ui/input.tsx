import React from "react";
import { cn } from "@/src/lib/utils";

export type InputProps = React.InputHTMLAttributes<HTMLInputElement>;

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, ...props }, ref) => (
    <input ref={ref} className={cn("field file:border-0 file:bg-transparent file:font-medium", className)} {...props} />
  ),
);
Input.displayName = "Input";
