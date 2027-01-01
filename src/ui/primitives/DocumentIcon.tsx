/**
 * Collaborative document catalog mark for the plugin manager and workspace entry: a folded-corner
 * sheet with structured text lines matching the host's monochrome stroke weight.
 */
export function DocumentIcon({ size = 24 }: { size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" style={{ display: "block", flexShrink: 0 }}>
    <path d="M6 3.5h8.2L19 8.3V20a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 20V5A1.5 1.5 0 0 1 6 3.5Z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
    <path d="M14 3.5V8.5H19" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    <path d="M8 12h8M8 15.5h8M8 19h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    <rect x="8" y="7.2" width="3.5" height="2" rx="0.8" fill="currentColor" />
  </svg>;
}
