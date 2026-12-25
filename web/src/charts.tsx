// Charts for the home screen, drawn with plain HTML so they stay sharp, small and readable by screen readers.
import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

/** Checked for contrast and colour blindness on a white card. */
export const SERIES = ["#378ADD", "#D85A30"];

export interface BarGroup { label: string; title: string; values: number[] }

const named = (value: number, name: string) => value === 1 && name === "leads" ? "lead" : name;

/** A round number at or above the highest value, even so the middle line is a whole number too. */
const niceMax = (value: number) => {
  if (value <= 2) return 2;
  const unit = 10 ** Math.floor(Math.log10(value));
  const steps = [1, 2, 4, 5, 6, 8, 10].map((step) => step * unit).filter((step) => step % 2 === 0);
  return steps.find((step) => step >= value) ?? 10 * unit;
};

/** Vertical bars from zero. Point, tap or use the arrow keys to read a group. */
export function BarChart({ groups, names, every = 1, label }: { groups: BarGroup[]; names: string[]; every?: number; label: string }) {
  const plot = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<number | null>(null);
  const top = niceMax(Math.max(...groups.flatMap((g) => g.values)));
  const picked = at == null ? undefined : groups[at];
  const pick = (event: PointerEvent) => {
    const box = plot.current!.getBoundingClientRect();
    setAt(Math.max(0, Math.min(groups.length - 1, Math.floor(((event.clientX - box.left) / box.width) * groups.length))));
  };
  const onKey = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (event.key === "Escape") setAt(null);
    if (!step) return;
    event.preventDefault();
    setAt((now) => Math.max(0, Math.min(groups.length - 1, now == null ? groups.length - 1 : now + step)));
  };
  return (
    <div className="chart">
      <div className="chart-y" aria-hidden="true"><span>{top}</span><span>{top / 2}</span><span>0</span></div>
      <div className="chart-plot" ref={plot} tabIndex={0} role="group" aria-label={`${label}. Use the arrow keys to read each bar.`}
        onPointerMove={pick} onPointerDown={pick} onPointerLeave={(e) => { if (e.pointerType === "mouse") setAt(null); }} onKeyDown={onKey} onBlur={() => setAt(null)}>
        <i className="chart-line" style={{ bottom: "100%" }} /><i className="chart-line" style={{ bottom: "50%" }} />
        {groups.map((group, index) => (
          <div key={group.title} className={`chart-group${at == null || at === index ? "" : " off"}`}>
            {group.values.map((value, series) => <i key={names[series]} style={{ height: `${(value / top) * 100}%`, background: SERIES[series] }} />)}
          </div>
        ))}
        {picked && (
          <div className="chart-tip" style={{ left: `clamp(72px, ${((at! + 0.5) / groups.length) * 100}%, calc(100% - 72px))` }}>
            <span>{picked.title}</span>
            {picked.values.map((value, series) => (
              <div key={names[series]}><i style={{ background: SERIES[series] }} /><b>{value}</b> {named(value, names[series])}</div>
            ))}
          </div>
        )}
      </div>
      <div className="chart-x" aria-hidden="true">
        {groups.map((group, index) => <span key={group.title}>{(groups.length - 1 - index) % every === 0 ? group.label : ""}</span>)}
      </div>
      <p className="sr-only" aria-live="polite">{picked && `${picked.title}: ${picked.values.map((value, series) => `${value} ${named(value, names[series])}`).join(", ")}`}</p>
    </div>
  );
}

export interface Rank { key: string; label: string; count: number }

/** Named bars with their counts, longest first. Choosing one filters the page; choosing it again clears it. */
export function RankList({ items, selected, onSelect }: { items: Rank[]; selected?: string | null; onSelect: (key: string) => void }) {
  const total = items.reduce((sum, item) => sum + item.count, 0);
  return (
    <div className="ranks">
      {items.map((item) => (
        <button key={item.key} className={`rank${selected && selected !== item.key ? " off" : ""}`} aria-pressed={selected === undefined ? undefined : selected === item.key}
          title={item.label} onClick={() => onSelect(item.key)}>
          <span className="rank-name">{item.label}</span>
          <b>{item.count}</b><span className="rank-share">{total ? Math.round((item.count / total) * 100) : 0}%</span>
          <span className="rank-bar"><i style={{ width: `${total ? (item.count / total) * 100 : 0}%`, background: SERIES[0] }} /></span>
        </button>
      ))}
    </div>
  );
}
