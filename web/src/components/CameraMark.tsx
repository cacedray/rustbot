import React from "react";

// A camera body with its lens hood and a recording dot, as an inline SVG.
// Drawn in `currentColor`, so the link it sits in decides the colour (the
// accent red in the top bar).
const CameraMark: React.FC<{ size?: number }> = ({ size = 18 }) => (
    <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <rect x="2.5" y="6.5" width="13" height="11" rx="1.5" />
        <path d="M15.5 10.6 21.5 7v10l-6-3.6z" />
        <circle cx="6.6" cy="10.4" r="1.3" fill="currentColor" stroke="none" />
    </svg>
);

export default CameraMark;
