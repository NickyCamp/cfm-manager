// One foldable category on the admin panel's Activity tab.
import type { ComponentProps, ReactNode } from "react";

/** `count`: what's waiting in the section, shown beside the heading so it's seen while folded. */
export function ActivitySection({ title, count, children, ...rest }: { title: string; count?: ReactNode } & Omit<ComponentProps<"details">, "title">) {
  return (
    <details className="panel mk-setup act-sec" {...rest}>
      <summary><h3>{title}</h3>{count ? <span className="muted small"> · {count}</span> : null}</summary>
      {children}
    </details>
  );
}
