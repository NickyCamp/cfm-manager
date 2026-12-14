// Seasonal holiday decorations (2026-12-14). Delete this file and its use in layout.tsx after the holidays.

function Snowman({ size }: { size: number }) {
  return (
    <svg width={size} height={size * 1.4} viewBox="0 0 60 84">
      <path d="M14 46 2 36M46 46l12-10" stroke="#8a5a2b" strokeWidth="3" strokeLinecap="round" />
      <circle cx="30" cy="63" r="20" fill="#fff" />
      <circle cx="30" cy="34" r="14" fill="#fff" />
      <path d="M17 44q13 8 26 0v6q-13 8-26 0z" fill="#c8252c" />
      <path d="M18 23h24M22 23V9h16v14" stroke="#c8252c" strokeWidth="4" fill="#c8252c" />
      <circle cx="25" cy="31" r="2" fill="#0b2218" />
      <circle cx="35" cy="31" r="2" fill="#0b2218" />
      <path d="m30 35 12 3-12 3z" fill="#f08a24" />
      <circle cx="30" cy="59" r="2.5" fill="#0b2218" />
      <circle cx="30" cy="69" r="2.5" fill="#0b2218" />
    </svg>
  );
}

export function HolidayTrim() {
  return (
    <div aria-hidden="true">
      <div className="flakes">
        {Array.from({ length: 18 }, (_, i) => (
          <span
            key={i}
            style={{ left: `${(i * 37 + 5) % 97}%`, fontSize: 8 + (i % 4) * 4, animationDuration: `${11 + (i % 6) * 2}s`, animationDelay: `-${(i * 29) % 19}s` }}
          >
            {"❄︎"}
          </span>
        ))}
      </div>
      <div className="snowbank">
        <Snowman size={46} />
        <Snowman size={32} />
      </div>
    </div>
  );
}
