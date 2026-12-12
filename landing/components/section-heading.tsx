import { cn } from "@/lib/utils";

export function SectionHeading({
  eyebrow,
  title,
  body,
  id,
  inverted = false,
  className,
}: {
  eyebrow: string;
  title: string;
  body?: string;
  id?: string;
  inverted?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("flex max-w-2xl flex-col gap-4", className)}>
      <p
        className={cn(
          "text-sm font-semibold uppercase tracking-widest",
          inverted ? "text-primary-bright" : "text-primary",
        )}
      >
        {eyebrow}
      </p>
      <h2
        id={id}
        className={cn(
          "text-balance font-display text-3xl font-bold tracking-tight md:text-4xl",
          inverted ? "text-navy-foreground" : "text-navy",
        )}
      >
        {title}
      </h2>
      {body ? (
        <p
          className={cn(
            "text-pretty text-base leading-relaxed md:text-lg",
            inverted ? "text-navy-muted" : "text-muted-foreground",
          )}
        >
          {body}
        </p>
      ) : null}
    </div>
  );
}
