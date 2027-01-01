/**
 * Spreadsheet catalog mark for the plugin manager and workspace entry: a crisp grid table
 * matching the host's monochrome stroke weight.
 */
export function SpreadsheetIcon({ size = 24 }: { size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" style={{ display: "block", flexShrink: 0 }}>
    <rect x="3" y="4" width="18" height="16" rx="2" stroke="currentColor" strokeWidth="1.6" />
    <path d="M3 9.5h18M3 14.5h18M9 9.5V20M15 9.5V20" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    <rect x="5" y="6" width="5" height="1.5" rx="0.75" fill="currentColor" />
  </svg>;
}
