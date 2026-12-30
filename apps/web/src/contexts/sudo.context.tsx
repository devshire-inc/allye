import { createContext, useContext, useState, useCallback, useRef, type ReactNode } from 'react'
import { setOnSudoRequiredCallback } from '@/services/api'
import { SudoVerifyDialog } from '@/components/auth/SudoVerifyDialog'

interface SudoContextType {
  requestSudo: () => Promise<boolean>
}

const SudoContext = createContext<SudoContextType | null>(null)

export function useSudo() {
  const ctx = useContext(SudoContext)
  if (!ctx) throw new Error('useSudo must be used within SudoProvider')
  return ctx
}

export function SudoProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const resolveRef = useRef<((value: boolean) => void) | null>(null)

  const requestSudo = useCallback((): Promise<boolean> => {
    return new Promise((resolve) => {
      resolveRef.current = resolve
      setOpen(true)
    })
  }, [])

  const handleSuccess = useCallback(() => {
    setOpen(false)
    resolveRef.current?.(true)
    resolveRef.current = null
  }, [])

  const handleCancel = useCallback(() => {
    setOpen(false)
    resolveRef.current?.(false)
    resolveRef.current = null
  }, [])

  // Register the callback on the API interceptor
  useState(() => {
    setOnSudoRequiredCallback(requestSudo)
    return null
  })

  return (
    <SudoContext.Provider value={{ requestSudo }}>
      {children}
      <SudoVerifyDialog open={open} onSuccess={handleSuccess} onCancel={handleCancel} />
    </SudoContext.Provider>
  )
}
