// From the BioBank root, rebuild after adding utility classes to a template.
// npx --yes tailwindcss@3.4.17 -c scripts/tailwind.config.cjs -o static/css/utilities.css --minify
const root = require('node:path').resolve(__dirname, '..').replaceAll('\\', '/');

module.exports = {
    content: [root + '/static/index.html', root + '/static/js/*.js'],
    // editor.js chooses the number of columns after measuring the choices.
    safelist: ['grid-cols-1', 'grid-cols-2', 'grid-cols-3', 'grid-cols-4', 'grid-cols-5', 'grid-cols-6'],
    darkMode: 'class',
    theme: {
        extend: {
            colors: {
                brand: {
                    50: 'rgba(var(--brand-50-rgb), <alpha-value>)',
                    100: 'rgba(var(--brand-100-rgb), <alpha-value>)',
                    200: 'rgba(var(--brand-200-rgb), <alpha-value>)',
                    500: 'rgba(var(--brand-500-rgb), <alpha-value>)',
                    600: 'rgba(var(--brand-600-rgb), <alpha-value>)',
                    700: 'rgba(var(--brand-700-rgb), <alpha-value>)',
                    900: 'rgba(var(--brand-900-rgb), <alpha-value>)',
                }
            },
            fontFamily: {
                sans: [
                    'Inter', 'Outfit',
                    '-apple-system', 'BlinkMacSystemFont', '"SF Pro Text"', '"PingFang SC"', '"Hiragino Sans GB"',
                    '"Segoe UI"', '"Microsoft YaHei"', '"微软雅黑"',
                    'Roboto', 'Helvetica Neue', 'Arial', 'sans-serif'
                ],
            }
        }
    }
};
