import Image from "next/image";
import { cn } from "@/lib/utils";

export function Logo({ className, inverted = false }: { className?: string; inverted?: boolean }) {
  return (
    <span className={cn("inline-flex items-center gap-2.5", className)}>
      <Image src="/logo.png" alt="" width={32} height={32} className="size-8 rounded-lg" priority />
      <span
        className={cn(
          "font-display text-lg font-extrabold tracking-tight",
          inverted ? "text-navy-foreground" : "text-navy",
        )}
      >
        IDUKAA
      </span>
    </span>
  );
}
