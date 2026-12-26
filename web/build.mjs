import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });
for (const file of ['index.html', 'styles.css', 'app.js']) {
  cpSync(file, `dist/${file}`);
}
writeFileSync('dist/config.js', `window.TOMATO_API_BASE_URL = ${JSON.stringify(process.env.TOMATO_API_BASE_URL || '')};\n`);
