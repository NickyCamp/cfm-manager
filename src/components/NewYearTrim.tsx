// New Year's decorations: confetti and fireworks behind the page, and a "2027" at its foot. Always in the page;
// globals.css shows them only under data-theme="newyear" (src/lib/theme.ts decides by date).

function Burst({ className }: { className: string }) {
  return (
    <svg className={`ny-burst ${className}`} viewBox="-50 -50 100 100">
      {Array.from({ length: 12 }, (_, i) => (
        <g key={i} transform={`rotate(${i * 30})`}>
          <path d="M0 -16V-36" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
          <circle cy="-44" r="2.2" fill="currentColor" />
        </g>
      ))}
    </svg>
  );
}

export function NewYearTrim() {
  return (
    <>
      <div className="ny-sky" aria-hidden="true">
        <Burst className="ny-b1" />
        <Burst className="ny-b2" />
        <Burst className="ny-b3" />
        {Array.from({ length: 24 }, (_, i) => (
          <i
            key={i}
            style={{ left: `${(i * 41 + 3) % 99}%`, animationDuration: `${9 + (i % 6) * 2}s`, animationDelay: `-${(i * 31) % 17}s` }}
          />
        ))}
      </div>
      <div className="ny-year" aria-hidden="true">
        <Burst className="ny-small" />
        <span>2027</span>
        <Burst className="ny-small" />
      </div>
    </>
  );
}
