// The dev entry. Retouche's instrument must be the very first import, before React. vite.config's torqHtml plugin
// points index.html here in `bun run dev` (and nowhere else), so a production build never reaches this file or
// Retouche itself. TORQ_RETOUCHE=off (CI, the screenshot tests) keeps index.html on ./main.tsx.
import 'retouche-dev/instrument'
import './main'
import { Retouche } from 'retouche-dev'
import { createRoot } from 'react-dom/client'
import config from '../retouche.config'

const host = document.createElement('div')
document.body.append(host)
createRoot(host).render(<Retouche config={config} />)
