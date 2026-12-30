import { useLocation } from "react-router-dom";

export function LocationProbe() {
  const { pathname, search } = useLocation();
  return (
    <>
      <span data-testid="location">{pathname}</span>
      <span data-testid="search">{search}</span>
    </>
  );
}
