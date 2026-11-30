import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';
import { applyColor, applyTheme, getColor, getTheme } from './theme';
import { t } from './i18n';

applyTheme(getTheme()); // before the first render, so the page does not flash in the wrong theme
applyColor('accent', getColor('accent'));
applyColor('tone', getColor('tone'));

if (!window.isSecureContext || !globalThis.crypto?.subtle) {
  document.getElementById('root').textContent =
    t('TeamVault работает только по HTTPS (или на localhost): браузер не даёт доступ к WebCrypto на незащищённых страницах.');
} else {
  createRoot(document.getElementById('root')).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
