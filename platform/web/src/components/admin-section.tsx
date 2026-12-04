import { useEffect, useState, type ReactNode } from "react";
import { useLocation } from "react-router";
import { ChevronRight } from "lucide-react";
import { cx } from "./ui";

export function AdminSection({
  id,
  title,
  desc,
  defaultOpen = false,
  children,
}: {
  id: string;
  title: string;
  desc?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const { hash } = useLocation();
  const [open, setOpen] = useState(defaultOpen || hash === "#" + id);
  useEffect(() => {
    if (hash === "#" + id) {
      setOpen(true);
      document.getElementById(id)?.scrollIntoView({ block: "start" });
    }
  }, [hash, id]);
  return (
    <details
      id={id}
      className="group scroll-mt-6 overflow-hidden rounded-xl border border-border bg-card shadow-[var(--app-shadow)]"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="flex cursor-pointer list-none items-start gap-3 px-5 py-4 transition-colors select-none hover:bg-black/[0.02] dark:hover:bg-white/[0.03] [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={16}
          aria-hidden
          className={cx("mt-0.5 shrink-0 text-neutral-400 transition-transform duration-150", open && "rotate-90 text-foreground")}
        />
        <div className="min-w-0 flex-1">
          <div className="text-[15px] leading-5 font-semibold text-foreground">{title}</div>
          {desc && <p className="mt-1 text-xs leading-5 text-muted-foreground">{desc}</p>}
        </div>
      </summary>
      {open && <div className="border-t border-border/70 px-5 py-5">{children}</div>}
    </details>
  );
}
