import type { ReactNode } from 'react';

/** One numbered card of the setup page. */
export function Step({ n, id, title, description, children, aside }: { n: number; id: string; title: string; description?: string; children: ReactNode; aside?: ReactNode }) {
  return <section id={id} className="card scroll-mt-3" data-tour={`setup-${id}`}>
    <header className="flex items-start gap-3 border-b border-line px-4 py-3 sm:px-5">
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-accent-soft text-sm font-bold text-accent-ink">{n}</span>
      <div className="min-w-0 flex-1"><h2 className="text-[15px] font-semibold">{title}</h2>{description && <p className="hint mt-0.5">{description}</p>}</div>
      {aside}
    </header>
    <div className="space-y-4 p-4 sm:p-5">{children}</div>
  </section>;
}
