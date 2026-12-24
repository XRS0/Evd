import { cn } from "../lib/utils";

interface BrandProps {
  compact?: boolean;
  size?: "sm" | "md" | "lg";
  className?: string;
}

export function Brand({ compact = false, size = "md", className }: BrandProps) {
  const fullSize = size === "sm" ? "h-10 w-[130px]" : size === "lg" ? "h-20 w-[260px]" : "h-12 w-[156px]";
  return (
    <span className={cn("inline-flex shrink-0 items-center", className)}>
      {compact ? <img
        src="/brand/evd-mark.svg?v=edge-20261018"
        alt="Edge Video Deck"
        width={64}
        height={64}
        draggable={false}
        className={cn("shrink-0", size === "sm" ? "h-8 w-8" : size === "lg" ? "h-14 w-14" : "h-10 w-10")}
      /> : <>
        <img src="/brand/evd-logo.svg?v=edge-20261018" alt="Edge Video Deck" width={208} height={64} draggable={false} className={cn("max-w-none shrink-0 dark:hidden", fullSize)} />
        <img src="/brand/evd-logo-inverse.svg?v=edge-20261018" alt="Edge Video Deck" width={208} height={64} draggable={false} className={cn("hidden max-w-none shrink-0 dark:block", fullSize)} />
      </>}
    </span>
  );
}
