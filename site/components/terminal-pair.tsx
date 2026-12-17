export function TerminalPair() {
  return (
    <svg viewBox="0 0 460 340" aria-hidden="true" className="grid-paper hidden w-full lg:block">
      <defs>
        <pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse">
          <path d="M0 6 6 0" className="stroke-gray-alpha-400" />
        </pattern>
      </defs>
      <g fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M105 201V94Q105 78 121 78H267M355 139V246Q355 262 339 262H193" strokeDasharray="4 5" />
        <path d="m224 72 6 6-6 6m12 172-6 6 6 6" />
      </g>
      {['macOS', 'Windows'].map((os, i) => (
        <g key={os} transform={i ? 'translate(251 31)' : 'translate(29 195)'}>
          <rect x="7" y="7" width="180" height="114" rx="9" fill="url(#hatch)" />
          <rect width="180" height="114" rx="9" className="fill-background-100 stroke-gray-800" />
          <path d="M0 30h180" className="stroke-gray-alpha-400" />
          <text x="13" y="20" className="fill-gray-1000 font-mono text-xs">{os}</text>
          <circle cx="163" cy="15" r="4" className="fill-teal-700" />
          <path d="m16 49 5 5-5 5m10 0h9" stroke="currentColor" strokeWidth="2" fill="none" />
          <path d="M16 76h54m7 0h37m-98 13h85" className="stroke-gray-400" strokeWidth="4" />
          <path d={i ? 'M122 76h20m-33 13h50' : 'M122 76h36m-49 13h21'} className="stroke-teal-700" strokeWidth="4" />
        </g>
      ))}
      <g className="stroke-teal-800 fill-background-100" strokeWidth="1.5">
        <circle cx="105" cy="195" r="5" /><circle cx="355" cy="145" r="5" />
        <rect x="150" y="65" width="30" height="26" rx="5" />
        <path d="m162 73-5 5 5 5m6-10 5 5-5 5" fill="none" />
        <rect x="280" y="249" width="30" height="26" rx="5" />
        <path d="m289 262 4 4 8-8" fill="none" />
      </g>
    </svg>
  )
}
