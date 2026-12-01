import { AuthProvider, useAuth, ThemeProvider } from './context'
import { LoginPage } from './components/LoginPage'
import { Dashboard } from './components/Dashboard'
import { LoadingScreen } from './components/LoadingScreen'
import { NotFoundPage } from './components/NotFoundPage'
import { isAllowedFrontendRoute } from './utils/route-guard'
import './index.css'

function AuthFlow() {
  const { user, loading } = useAuth()

  if (loading) {
    return <LoadingScreen />
  }

  if (user) {
    return <Dashboard />
  }

  return <LoginPage />
}

export default function App() {
  const pathname = typeof window !== 'undefined' ? window.location.pathname : '/'
  const isAllowedRoute = isAllowedFrontendRoute(pathname)

  return (
    <ThemeProvider>
      {isAllowedRoute ? (
        <AuthProvider>
          <AuthFlow />
        </AuthProvider>
      ) : (
        <NotFoundPage />
      )}
    </ThemeProvider>
  )
}
