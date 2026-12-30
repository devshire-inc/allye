import type { Config } from "tailwindcss";
import plugin from "tailwindcss/plugin";
import tailwindcssAnimate from "tailwindcss-animate";
import tailwindcssTypography from "@tailwindcss/typography";
import { TAILWIND_AY } from "./src/v2/tokens/scales";

export default {
  darkMode: ["class"],
  content: ["./pages/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}", "./app/**/*.{ts,tsx}", "./src/**/*.{ts,tsx}"],
  prefix: "",
  theme: {
    container: {
      center: true,
      padding: "1.5rem",
      screens: {
        "2xl": "1400px",
      },
    },
    extend: {
      fontFamily: {
        sans: ['Inter', 'system-ui', '-apple-system', 'sans-serif'],
        mono: ['JetBrains Mono', 'ui-monospace', 'monospace'],
        // Press Start 2P — APENAS em contexto arcade/terminal (regra do DS).
        pixel: ['"Press Start 2P"', 'monospace'],
        // Live HUD labels (ALY-206 BR-08): `font-ay-hud`; the monospace token font when Silkscreen fails to load.
        'ay-hud': ['Silkscreen', 'JetBrains Mono', 'ui-monospace', 'monospace'],
      },
      fontSize: {
        'xs': ['0.7rem', { lineHeight: '1rem' }],
        'sm': ['0.8rem', { lineHeight: '1.25rem' }],
        'base': ['0.9rem', { lineHeight: '1.5rem' }],
        'lg': ['1rem', { lineHeight: '1.5rem' }],
        'xl': ['1.125rem', { lineHeight: '1.75rem' }],
        '2xl': ['1.25rem', { lineHeight: '1.75rem' }],
        '3xl': ['1.5rem', { lineHeight: '2rem' }],
        ...TAILWIND_AY.fontSize,
      },
      colors: {
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        success: {
          DEFAULT: "hsl(var(--success))",
          foreground: "hsl(var(--success-foreground))",
        },
        warning: {
          DEFAULT: "hsl(var(--warning))",
          foreground: "hsl(var(--warning-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
        sidebar: {
          DEFAULT: "hsl(var(--sidebar-background))",
          foreground: "hsl(var(--sidebar-foreground))",
          primary: "hsl(var(--sidebar-primary))",
          "primary-foreground": "hsl(var(--sidebar-primary-foreground))",
          accent: "hsl(var(--sidebar-accent))",
          "accent-foreground": "hsl(var(--sidebar-accent-foreground))",
          border: "hsl(var(--sidebar-border))",
          ring: "hsl(var(--sidebar-ring))",
          muted: "hsl(var(--sidebar-muted))",
        },
        // Extra tokens
        "accent-dim": "hsl(var(--accent-dim))",
        "accent-muted": "hsl(var(--accent-muted))",
        "border-medium": "hsl(var(--border-medium))",
        "border-strong": "hsl(var(--border-strong))",
        terminal: "hsl(var(--terminal))",
        arcade: {
          DEFAULT: "hsl(var(--arcade))",
          dim: "hsl(var(--arcade-dim))",
        },
        priority: {
          high: "hsl(var(--priority-high))",
          medium: "hsl(var(--priority-medium))",
          low: "hsl(var(--priority-low))",
        },
        // v2 tokens (ALY-68): `bg-ay-bg`, `text-ay-t2` ...
        ay: TAILWIND_AY.colors,
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
        xl: "var(--radius-lg)",
        "2xl": "0.875rem",
        "3xl": "1rem",
        ...TAILWIND_AY.borderRadius,
      },
      // v2 spacing steps plus the exact prototype sizes (ALY-70.9): `p-ay-12`, `h-ay-cover`, `w-ay-composer`.
      spacing: {
        ...TAILWIND_AY.spacing,
        ...TAILWIND_AY.sizes,
        // Safe-area keys (ALY-272 D-09, AC-11): the insets of src/v2/tokens/safe-area.css, kept out of SIZES because
        // they are not fixed lengths. The tab bar grows only by the excess of the bottom inset over its 1.5rem
        // (24px) padding: at zero insets `ay-tabbar-safe` is the 5.25rem of `ay-tabbar` and `ay-tabbar-pad` is 1.5rem.
        "ay-safe-top": "var(--ay-safe-top)",
        "ay-safe-right": "var(--ay-safe-right)",
        "ay-safe-bottom": "var(--ay-safe-bottom)",
        "ay-safe-left": "var(--ay-safe-left)",
        "ay-tabbar-safe": "calc(5.25rem + max(0rem, var(--ay-safe-bottom) - 1.5rem))",
        "ay-tabbar-pad": "max(1.5rem, var(--ay-safe-bottom))",
        // Overlay keys (ALY-272.6, AC-13): `max(existing padding, inset)`, so an overlay keeps its padding and a
        // notch or home indicator only ever adds to it; at zero insets each equals the old padding (16, 24, 32).
        "ay-inset-top": "max(1rem, var(--ay-safe-top))",
        "ay-inset-right": "max(1rem, var(--ay-safe-right))",
        "ay-inset-bottom": "max(1rem, var(--ay-safe-bottom))",
        "ay-inset-left": "max(1rem, var(--ay-safe-left))",
        "ay-inset-24-top": "max(1.5rem, var(--ay-safe-top))",
        "ay-inset-24-right": "max(1.5rem, var(--ay-safe-right))",
        "ay-inset-24-bottom": "max(1.5rem, var(--ay-safe-bottom))",
        "ay-sheet-pad-bottom": "max(2rem, var(--ay-safe-bottom))",
        // A full-height surface that starts below the top inset (task drawer, KB move dialog): `h-`/`max-h-ay-dvh-safe`.
        "ay-dvh-safe": "calc(100dvh - var(--ay-safe-top))",
      },
      // Bottom sheet height cap (ALY-176): leaves the scrim and the status bar visible above the sheet.
      maxHeight: { "ay-sheet": "85dvh" },
      transitionDuration: TAILWIND_AY.transitionDuration,
      transitionTimingFunction: TAILWIND_AY.transitionTimingFunction,
      boxShadow: TAILWIND_AY.boxShadow,
      keyframes: {
        ...TAILWIND_AY.keyframes,
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
        "fade-in": {
          from: { opacity: "0" },
          to: { opacity: "1" },
        },
        "slide-in-left": {
          from: { transform: "translateX(-100%)" },
          to: { transform: "translateX(0)" },
        },
      },
      animation: {
        ...TAILWIND_AY.animation,
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        "fade-in": "fade-in 0.2s ease-out",
        "slide-in-left": "slide-in-left 0.3s ease-out",
      },
    },
  },
  plugins: [
    tailwindcssAnimate,
    tailwindcssTypography,
    // v2 (ALY-69.1, NFR-01): `coarse:` applies touch-size steps on touch devices (Tailwind 3.4 has no
    // pointer-coarse). A variant plugin, so the resolved theme stays untouched.
    plugin(({ addVariant }) => addVariant("coarse", "@media (pointer: coarse)")),
  ],
} satisfies Config;
