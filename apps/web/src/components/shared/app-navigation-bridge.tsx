import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { registerAppNavigate } from "@/lib/app-navigation";

/** Mount once inside the Router: lets toasts (rendered outside it) navigate. */
export function AppNavigationBridge() {
  const navigate = useNavigate();
  useEffect(() => {
    registerAppNavigate(navigate);
    return () => registerAppNavigate(null);
  }, [navigate]);
  return null;
}
