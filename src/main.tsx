import './lib/zodConfig' // must stay first: configures zod before any schema is created
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from '@/app/App'
import { captureInstallPrompt } from '@/lib/install'
import { registerServiceWorker } from '@/lib/registerServiceWorker'
import './index.css'

// The browser announces installability once, possibly before the app has drawn: listen first.
captureInstallPrompt()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

registerServiceWorker()
