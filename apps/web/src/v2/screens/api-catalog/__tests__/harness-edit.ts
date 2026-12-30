import { Route, Routes } from "react-router-dom";
import { createElement } from "react";

import { ConfirmProvider } from "@v2/ui";

import { renderWithProviders } from "@/test/render";

import ApiCatalogEditScreen from "../ApiCatalogEditScreen";
import { LocationProbe } from "./LocationProbe";

/** Renders the edit screen at `/api-catalog/{slug}/edit` with a location probe (callers mock auth, services and sonner). */
export function renderEdit(slug = "petstore") {
  return renderWithProviders(
    createElement(
      ConfirmProvider,
      null,
      createElement(
        Routes,
        null,
        createElement(Route, { path: "/api-catalog/:slug/edit", element: createElement(ApiCatalogEditScreen) }),
        createElement(Route, { path: "*", element: null }),
      ),
      createElement(LocationProbe),
    ),
    { routerProps: { initialEntries: [`/api-catalog/${slug}/edit`] } },
  );
}
