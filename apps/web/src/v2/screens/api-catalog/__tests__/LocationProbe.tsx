import { useLocation } from "react-router-dom";

export function LocationProbe() {
  const { pathname } = useLocation();
  return <span data-testid="location">{pathname}</span>;
}
