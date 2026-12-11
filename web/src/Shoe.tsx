// The product: an original side-profile drawing of the invented "Curbside 500", toe to the right.
// Heavy line for the silhouette, lighter line for panels; yellow only on the heel (the page's "forward" colour).
const EYELETS = [0, 1, 2, 3, 4].map((i) => ({ x: 296 + i * 30, y: 101 + i * 11 }));

export function Shoe() {
  return (
    <svg className="shoe" viewBox="0 52 660 216" role="img" aria-label="Side view of the Curbside 500: chalk white upper, black eyestay and saddle, yellow heel panel, white sole">
      <g stroke="#000" strokeLinejoin="round" strokeLinecap="round">
        {/* outsole, with tread notches */}
        <path d="M62 250 L592 247 C604 247 610 254 603 261 L72 265 C60 265 56 256 62 250 Z" fill="#000" strokeWidth="5" />
        {Array.from({ length: 17 }, (_, i) => 96 + i * 29).map((x) => (
          <path key={x} d={`M${x} 256 L${x + 8} 256`} stroke="#e3e3dc" strokeWidth="3" />
        ))}
        {/* midsole, with a road-marking dash along it */}
        <path d="M50 202 C50 190 58 183 72 183 L522 191 C562 193 600 199 608 215 C614 229 606 245 588 247 L74 250 C58 250 50 240 50 226 Z" fill="#fff" strokeWidth="5" />
        <path d="M108 218 L522 225" strokeWidth="3" strokeDasharray="22 14" fill="none" />
        {/* upper silhouette */}
        <path
          d="M72 183 C64 150 66 118 82 98 C92 86 108 84 120 92 L176 120 C196 104 214 82 232 66 C240 58 252 58 258 66 L278 92 C332 120 422 150 502 168 C542 176 582 186 598 203 L608 215 C600 199 562 193 522 191 Z"
          fill="#fbfbf8" strokeWidth="5"
        />
        {/* tongue, rising behind the laces */}
        <path d="M222 82 C230 66 248 62 258 70 L286 100 L250 118 Z" fill="#e3e3dc" strokeWidth="3" />
        {/* toe cap overlay */}
        <path d="M462 190 C455 177 461 165 477 162 C528 170 578 182 598 203 L606 213 C596 200 562 193 522 191 Z" fill="#e3e3dc" strokeWidth="3" />
        {/* saddle: one solid panel from the eyestay down into the midsole */}
        <path d="M318 112 L360 128 L338 189 L286 188 Z" fill="#000" strokeWidth="3" />
        {/* heel panel and pull tab */}
        <path d="M72 183 C64 150 66 118 82 98 C92 86 108 84 120 92 L130 97 C114 122 110 158 120 186 Z" fill="#ffd60a" strokeWidth="3" />
        <path d="M86 96 L80 70 C79 64 95 61 98 67 L106 91" fill="#000" strokeWidth="3" />
        <path d="M120 92 C140 104 158 112 176 120" fill="none" strokeWidth="3" />
        {/* eyestay carrying the eyelets */}
        <path d="M274 84 L450 148 L442 164 L266 101 Z" fill="#000" strokeWidth="3" />
        {/* lace ends: white cord with a black edge, rising from each eyelet back over the tongue */}
        {EYELETS.map(({ x, y }) => (
          <g key={x}>
            <path d={`M${x} ${y} L${x - 10} ${y - 14}`} strokeWidth="9" />
            <path d={`M${x} ${y} L${x - 10} ${y - 14}`} stroke="#fff" strokeWidth="4" />
            <circle cx={x} cy={y} r="3.5" fill="#fff" strokeWidth="2" />
          </g>
        ))}
      </g>
    </svg>
  );
}
