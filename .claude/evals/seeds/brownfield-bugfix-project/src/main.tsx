import {StrictMode} from 'react'
import {createRoot} from 'react-dom/client'

import {routes} from './app/routes'

const container = document.getElementById('root')
if (!container) throw new Error('#root 요소가 없다')

const page = routes.find(route => route.path === window.location.pathname)
createRoot(container).render(<StrictMode>{page ? page.element : <p>페이지를 찾을 수 없다</p>}</StrictMode>)
