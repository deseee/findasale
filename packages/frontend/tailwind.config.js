/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: [
    "./src/**/*.{js,ts,jsx,tsx,mdx}",
    "./pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./components/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        // FindA.Sale Design System — Phase 24
        warm: {
          50: '#FDFCFB',
          100: '#F9F7F4',  // primary background
          200: '#F0EBE3',
          300: '#E2D9CC',
          400: '#C4B69E',
          500: '#7D674B',  // secondary text / muted elements (was #8B7355, 4.2:1 on warm-100; now 4.5:1 or more on warm-200 and up)
          600: '#6B5A42',
          700: '#4A3F2F',
          800: '#2D261C',
          900: '#1A1A1A',  // primary text (17:1 contrast on warm-100)
        },
        amber: {
          DEFAULT: '#C2410C',  // accent / CTA (was #F97316; darkened 2026-10-23 so white text meets WCAG AA, 5.18:1)
          50: '#FFFBEB',
          100: '#FEF3C7',
          200: '#FDE68A',
          300: '#FCD34D',
          400: '#FBBF24',
          500: '#F59E0B',
          600: '#C2410C',  // primary accent (was #F97316, 2.8:1 with white text)
          // 700/800 re-pointed 2026-10-23 (first-sale QA): CTAs hover to amber-700 and some primary buttons
          // use bg-amber-700, which still rendered Tailwind's yellow-brown #B45309 beside the #C2410C orange.
          // Now the brand orange ramp: white text on 700 = 7.31:1, on 800 = 9.37:1; 700 text on amber-50 = 7.05:1.
          700: '#9A3412',  // was #B45309
          800: '#7C2D12',  // was #92400E
          900: '#78350F',
        },
        success: {
          DEFAULT: '#059669',  // sold / success states
          50: '#ECFDF5',
          100: '#D1FAE5',
          500: '#10B981',
          600: '#059669',
          700: '#047857',
        },
        // CD1: Brand sage-green — sustainability, calm, secondary accents
        // NOTE: sage-400 is intentionally darker than sage-500 (400 is the AA brand text color). Do not swap.
        sage: {
          DEFAULT: '#4A7A5C',
          50: '#F0F7F3',
          100: '#D9EDE3',
          200: '#B3DAC7',
          300: '#8DC6AB',
          400: '#4A7A5C',  // brand sage — taglines, secondary accents (WCAG AA 4.5:1 on warm-100)
          500: '#52876A',
          600: '#3E6E53',
          700: '#2D5440',
          800: '#1F3B2D',
          900: '#14261D',
          950: '#0C1812',
        },
      },
      opacity: {
        // Steps used as colour modifiers (border-white/8, border-black/18, bg-black/92). Tailwind only knows
        // multiples of 5, so without these entries it silently drops the class.
        6: '0.06',
        8: '0.08',
        12: '0.12',
        14: '0.14',
        18: '0.18',
        92: '0.92',
      },
      fontFamily: {
        // CD1: Fraunces — serif headlines (heritage, premium feel)
        heading: ['Fraunces', 'Georgia', 'ui-serif', 'serif'],
        body: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
      },
      fontSize: {
        // Mobile-first type scale
        'display': ['2rem', { lineHeight: '1.2', fontWeight: '700' }],      // 32px
        'display-sm': ['1.75rem', { lineHeight: '1.2', fontWeight: '700' }], // 28px (mobile)
        'h1': ['1.75rem', { lineHeight: '1.2', fontWeight: '700' }],        // 28px
        'h2': ['1.5rem', { lineHeight: '1.25', fontWeight: '600' }],        // 24px
        'h3': ['1.25rem', { lineHeight: '1.3', fontWeight: '600' }],        // 20px
        'body-lg': ['1.125rem', { lineHeight: '1.7' }],                     // 18px
        'body': ['1rem', { lineHeight: '1.7' }],                            // 16px
        'body-sm': ['0.875rem', { lineHeight: '1.6' }],                     // 14px
        'caption': ['0.75rem', { lineHeight: '1.5' }],                      // 12px
      },
      spacing: {
        // 8px grid system
        '4.5': '1.125rem',  // 18px
        '13': '3.25rem',    // 52px
        '15': '3.75rem',    // 60px — bottom nav clearance
        '18': '4.5rem',     // 72px
      },
      borderRadius: {
        'card': '0.75rem',  // 12px — consistent card radius
      },
      boxShadow: {
        'card': '0 1px 3px rgba(0, 0, 0, 0.08), 0 1px 2px rgba(0, 0, 0, 0.06)',
        'card-hover': '0 4px 12px rgba(0, 0, 0, 0.1), 0 2px 4px rgba(0, 0, 0, 0.06)',
        'nav': '0 -1px 3px rgba(0, 0, 0, 0.1)',
        'header': '0 1px 3px rgba(0, 0, 0, 0.08)',
      },
      minHeight: {
        'touch': '3rem',  // 48px — minimum touch target
      },
      minWidth: {
        'touch': '3rem',  // 48px
      },
      animation: {
        'slideIn': 'slideIn 0.3s ease-out',
        'fadeIn': 'fadeIn 0.2s ease-out',
      },
      keyframes: {
        slideIn: {
          from: { transform: 'translateX(400px)', opacity: '0' },
          to: { transform: 'translateX(0)', opacity: '1' },
        },
        fadeIn: {
          from: { opacity: '0' },
          to: { opacity: '1' },
        },
      },
    },
  },
  safelist: [
    'ring-2',
    'ring-amber-400',
    'ring-amber-500',
    'dark:ring-amber-500',
  ],
  plugins: [
    // For controls that only show while the pointer is over something: hide them with can-hover:, or a phone never shows them.
    // Some Android phones say that they can hover, so the pointer has to be a fine one too.
    ({ addVariant }) => {
      addVariant('can-hover', '@media (hover: hover) and (pointer: fine)');
      addVariant('no-hover', '@media (hover: none), (pointer: coarse)');
    },
  ],
}