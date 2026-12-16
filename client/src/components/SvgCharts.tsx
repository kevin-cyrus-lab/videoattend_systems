type TimelinePoint = {
  time?: string
  bucket?: string
  entries: number
  exits: number
  occupancy?: number
}

export function TimelineChart({ data, height = 190 }: { data: TimelinePoint[]; height?: number }) {
  if (!data || data.length === 0) {
    return (
      <div style={{ height, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--dim)', fontSize: 12 }}>
        No timeline events recorded for this session yet.
      </div>
    )
  }

  const w = 640
  const h = height
  const padL = 36
  const padR = 16
  const padT = 16
  const padB = 28
  const innerW = w - padL - padR
  const innerH = h - padT - padB

  const maxVal = Math.max(
    4,
    ...data.map((d) => Math.max(d.entries || 0, d.exits || 0, d.occupancy || 0))
  )

  const stepX = data.length > 1 ? innerW / (data.length - 1) : innerW / 2
  const toY = (v: number) => padT + innerH - (v / maxVal) * innerH

  const occPath = data
    .map((d, i) => `${i === 0 ? 'M' : 'L'} ${padL + i * stepX} ${toY(d.occupancy ?? d.entries)}`)
    .join(' ')

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: 'auto', display: 'block' }}>
      {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
        const y = padT + innerH * (1 - frac)
        const val = Math.round(maxVal * frac)
        return (
          <g key={frac}>
            <line x1={padL} y1={y} x2={w - padR} y2={y} stroke="#202736" strokeDasharray="3 3" />
            <text x={padL - 6} y={y + 3} textAnchor="end" fontSize="10" fill="#94a3b8">
              {val}
            </text>
          </g>
        )
      })}

      {data.map((d, i) => {
        const x = padL + i * stepX
        const barW = Math.max(4, Math.min(14, innerW / Math.max(data.length * 2.5, 6)))
        const entH = ((d.entries || 0) / maxVal) * innerH
        const extH = ((d.exits || 0) / maxVal) * innerH
        const label = d.time || d.bucket || ''
        const showLabel = i === 0 || i === data.length - 1 || i % Math.ceil(data.length / 6) === 0
        return (
          <g key={i}>
            <rect x={x - barW - 1} y={padT + innerH - entH} width={barW} height={entH} fill="#059669" opacity="0.85" rx="2" />
            <rect x={x + 1} y={padT + innerH - extH} width={barW} height={extH} fill="#d97706" opacity="0.85" rx="2" />
            {showLabel && (
              <text x={x} y={h - 8} textAnchor="middle" fontSize="10" fill="#94a3b8">
                {label}
              </text>
            )}
          </g>
        )
      })}

      {data.some((d) => d.occupancy !== undefined) && (
        <path d={occPath} fill="none" stroke="#3b82f6" strokeWidth="2.4" />
      )}
    </svg>
  )
}
