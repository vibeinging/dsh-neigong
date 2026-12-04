/** Pure-vector monochrome brand mark shared by enterprise sign-in and employee workbench surfaces. */
export function BrandMark({ size = 44, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M22.5 52H16.5C12.9101 52 10 49.0899 10 45.5V18.5C10 14.9101 12.9101 12 16.5 12H47.5C51.0899 12 54 14.9101 54 18.5V45.5C54 49.0899 51.0899 52 47.5 52H41.5"
        stroke="currentColor"
        strokeWidth="4.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M21.5 43.5V28.5C21.5 24.9101 24.4101 22 28 22H36C39.5899 22 42.5 24.9101 42.5 28.5V43.5"
        stroke="currentColor"
        strokeWidth="4.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M32 30.5V43.5"
        stroke="currentColor"
        strokeWidth="4.6"
        strokeLinecap="round"
      />
      <circle cx="32" cy="52" r="3.2" fill="currentColor" />
    </svg>
  )
}
