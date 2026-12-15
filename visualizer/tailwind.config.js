/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      fontFamily: {
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Monaco', 'Consolas', 'monospace'],
      },
      keyframes: {
        shake: {
          '0%, 100%': { transform: 'translateX(0)' },
          '20%': { transform: 'translateX(-3px)' },
          '40%': { transform: 'translateX(3px)' },
          '60%': { transform: 'translateX(-2px)' },
          '80%': { transform: 'translateX(2px)' },
        },
        crash: {
          '0%, 100%': { transform: 'translateX(0) scale(1)' },
          '15%': { transform: 'translateX(-7px) scale(1.02)' },
          '35%': { transform: 'translateX(7px)' },
          '55%': { transform: 'translateX(-5px)' },
          '75%': { transform: 'translateX(4px)' },
        },
        blink: {
          '0%, 100%': { opacity: '1' },
          '50%': { opacity: '0.35' },
        },
      },
      animation: {
        shake: 'shake 0.55s ease-in-out infinite',
        crash: 'crash 0.6s ease-in-out',
        blink: 'blink 0.9s ease-in-out infinite',
      },
    },
  },
  plugins: [],
};
