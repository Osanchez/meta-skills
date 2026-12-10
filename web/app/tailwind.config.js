/** Ethereal-Glass design system (from the high-end-visual-design skill), now native Tailwind.
 *  Colors resolve to CSS variables so the dark/light theme swap is a single attribute toggle. */
export default {
  darkMode: ['selector', '[data-theme="dark"]'],
  // The cron builder ships class names in its own dist, so Tailwind must scan it or its
  // utilities (including arbitrary ones like `bg-[hsl(var(--selected))]`) are never generated.
  content: ['./index.html', './src/**/*.{jsx,js}', './node_modules/@vpfaiz/cron-builder-ui/dist/**/*.js'],
  theme: {
    extend: {
      fontFamily: {
        // Inter everywhere. `display` is kept as a name so
        // existing font-display utilities still work, but it is the same face: hierarchy comes
        // from weight and size, and Inter's digits stay legible beside letters, which is what the
        // two geometric faces this replaces could not do.
        sans: ['Inter', 'system-ui', 'sans-serif'],
        display: ['Inter', 'system-ui', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
      colors: {
        bg: 'var(--bg)',
        panel: 'var(--panel)',
        'panel-hover': 'var(--panel-hover)',
        'panel-solid': 'var(--panel-solid)',
        well: 'var(--well)',
        head: 'var(--head)',
        'head-hover': 'var(--head-hover)',
        hair: 'var(--border)',
        'hair-strong': 'var(--border-strong)',
        ink: 'var(--text)',
        muted: 'var(--muted)',
        accent: 'var(--accent)',
        'accent-soft': 'var(--accent-soft)',
        'ok-soft': 'var(--success-soft)',
        'warn-soft': 'var(--warn-soft)',
        'bad-soft': 'var(--error-soft)',
        ok: 'var(--success)',
        warn: 'var(--warn)',
        bad: 'var(--error)',
        // shadcn-shaped aliases the cron builder's markup expects, mapped onto OUR tokens so the
        // widget inherits this app's theme instead of importing its own Tailwind reset.
        background: 'var(--bg)',
        foreground: 'var(--text)',
        card: 'var(--panel)',
        'card-foreground': 'var(--text)',
        'accent-foreground': 'var(--bg)',
        destructive: 'var(--error)',
        'destructive-foreground': 'var(--bg)',
        border: 'var(--border)',
      },
      borderRadius: { xl2: '18px', pill: '999px' },
      transitionTimingFunction: { spring: 'cubic-bezier(0.32,0.72,0,1)' },
      boxShadow: {
        glass: '0 18px 50px -12px rgba(0,0,0,0.7), inset 0 1px 0 rgba(255,255,255,0.08)',
        'glass-hover': '0 40px 80px -20px rgba(0,0,0,0.8), inset 0 1px 0 rgba(255,255,255,0.1)',
      },
      keyframes: {
        rise: {
          from: { opacity: '0', transform: 'translateY(18px)', filter: 'blur(6px)' },
          to: { opacity: '1', transform: 'translateY(0)', filter: 'blur(0)' },
        },
      },
      animation: { rise: 'rise 720ms cubic-bezier(0.32,0.72,0,1) both' },
    },
  },
  plugins: [],
};
