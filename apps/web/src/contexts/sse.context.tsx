/**
 * SSE Provider Context
 * Manages SSE connection lifecycle and provides access to SSE service
 */

import { createContext, useContext, useEffect, type ReactNode } from 'react'
import { sseService } from '@/lib/sse-service'
import { useAuth } from './auth.context'

interface SSEContextType {
  isConnected: boolean
}

const SSEContext = createContext<SSEContextType | null>(null)

export function SSEProvider({ children }: { children: ReactNode }) {
  const { isAuthenticated, user } = useAuth()

  useEffect(() => {
    // Connect to SSE when user is authenticated
    if (isAuthenticated && user) {
      const token = localStorage.getItem('access_token')
      if (token) {
        console.log('SSE Provider: Found token in localStorage, connecting...')
        sseService.connect(token)
      } else {
        console.error('SSE Provider: User authenticated but no token in localStorage')
      }
    } else {
      console.log('SSE Provider: User not authenticated', { isAuthenticated, hasUser: !!user })
    }

    // Cleanup: disconnect when component unmounts or auth changes
    return () => {
      if (!isAuthenticated) {
        console.log('SSE Provider: Disconnecting from SSE stream')
        sseService.disconnect()
      }
    }
  }, [isAuthenticated, user])

  const isConnected = sseService.isConnected()

  return (
    <SSEContext.Provider value={{ isConnected }}>
      {children}
    </SSEContext.Provider>
  )
}

export function useSSE() {
  const context = useContext(SSEContext)
  if (!context) {
    throw new Error('useSSE must be used within an SSEProvider')
  }
  return context
}

// Export singleton service for direct access if needed
export { sseService }
