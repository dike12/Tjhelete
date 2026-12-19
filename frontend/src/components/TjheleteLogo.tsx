import { useId } from "react";

interface TjheleteLogoProps {
  size?: number;
  className?: string;
}

/**
 * Tjhelete brand mark — Direction C2 ("The 28th–27th Orbit T").
 * Open slate cycle arc + emerald 28th reset arc framing a geometric T.
 */
export function TjheleteLogo({ size = 28, className = "" }: TjheleteLogoProps) {
  const uid = useId().replace(/:/g, "");
  const bgId = `tj-bg-${uid}`;
  const accId = `tj-acc-${uid}`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={bgId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#161C27" />
          <stop offset="100%" stopColor="#0E121A" />
        </linearGradient>
        <linearGradient id={accId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#34D399" />
          <stop offset="100%" stopColor="#10B981" />
        </linearGradient>
      </defs>
      <rect
        x="1"
        y="1"
        width="62"
        height="62"
        rx="15"
        fill={`url(#${bgId})`}
        stroke="#242E3F"
        strokeWidth="1.5"
      />
      <path
        d="M 32 10.5 A 21.5 21.5 0 1 0 53.5 32"
        stroke="#94A3B8"
        strokeOpacity="0.4"
        strokeWidth="3.6"
        strokeLinecap="round"
        fill="none"
      />
      <path
        d="M 38.5 11.5 A 21.5 21.5 0 0 1 52.5 25.5"
        stroke={`url(#${accId})`}
        strokeWidth="3.8"
        strokeLinecap="round"
        fill="none"
      />
      <rect x="20.5" y="21.5" width="23" height="5.8" rx="2.6" fill="#F1F5F9" />
      <rect x="29.1" y="25" width="5.8" height="19.5" rx="2.6" fill="#F1F5F9" />
    </svg>
  );
}
