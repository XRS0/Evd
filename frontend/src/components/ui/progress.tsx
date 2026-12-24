import { cn } from "@/src/lib/utils";

type ProgressProps = {
  value: number;
  label: string;
  tone?: "primary" | "success" | "muted";
  className?: string;
};

const fills = { primary: "bg-progress", success: "bg-success", muted: "bg-content-muted" };

export function Progress({ value, label, tone = "primary", className }: ProgressProps) {
  const percent = Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
  return (
    <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
      className={cn("h-1.5 overflow-hidden rounded-full bg-divider", className)}>
      <span className={cn("block h-full rounded-full motion-safe:transition-[width]", fills[tone])} style={{ width: `${percent}%` }} />
    </div>
  );
}
