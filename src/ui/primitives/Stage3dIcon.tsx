/**
 * Interactive 3D stage catalog mark for the plugin manager and workspace entry: an isometric cube
 * matching the host's monochrome stroke weight.
 */
export function Stage3dIcon({ size = 24 }: { size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" style={{ display: "block", flexShrink: 0 }}>
    <path d="M12 2.5L20.5 7.4v9.2L12 21.5l-8.5-4.9V7.4L12 2.5z" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M12 21.5V12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M20.5 7.4L12 12 3.5 7.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}
